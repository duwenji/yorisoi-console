import { CfnOutput, Duration, RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib';
import * as apigw from 'aws-cdk-lib/aws-apigateway';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as cwActions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as nodejs from 'aws-cdk-lib/aws-lambda-nodejs';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as scheduler from 'aws-cdk-lib/aws-scheduler';
import * as targets from 'aws-cdk-lib/aws-scheduler-targets';
import * as secrets from 'aws-cdk-lib/aws-secretsmanager';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as subscriptions from 'aws-cdk-lib/aws-sns-subscriptions';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import * as wafv2 from 'aws-cdk-lib/aws-wafv2';
import type { Construct } from 'constructs';
import { restApiDomain } from './domain.js';
import { localMaterialsConfigs } from './local-materials-config.js';
import { sharedWebAcl } from './waf.js';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type { RelayConfig } from './relay-config.js';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));

export interface RelayStackProps extends StackProps {
  config: RelayConfig;
}

/**
 * The operator's AI relay (platform API-AI-RELAY R-6): a stack of its own, so the console and the
 * relay don't stop each other. A REST API (it takes AWS WAF; an HTTP API doesn't), one Lambda that
 * calls Bedrock with its role, a table of nonces, tokens and counts, and the operator's settings in
 * Parameter Store.
 */
export class RelayStack extends Stack {
  constructor(scope: Construct, id: string, props: RelayStackProps) {
    super(scope, id, props);
    const { config } = props;
    const prod = config.name === 'prod';

    // Nonces, tokens and counts all expire (API-AI-RELAY「中継が残すもの」): nothing to back up.
    const table = new dynamodb.TableV2(this, 'Table', {
      partitionKey: { name: 'PK', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'SK', type: dynamodb.AttributeType.STRING },
      billing: dynamodb.Billing.onDemand(),
      timeToLiveAttribute: 'ttl',
      removalPolicy: RemovalPolicy.DESTROY,
    });

    // R-14: the operator changes these without a deploy; the Lambda reads them every 5 minutes.
    // CloudFormation only writes them when the value here changes, so a value set by hand stays.
    const dailyLimit = new ssm.StringParameter(this, 'DailyLimit', {
      parameterName: `/yorisoi-ai-relay/${config.name}/daily-limit`,
      stringValue: String(config.dailyLimit),
      description: 'Calls a day per install on the operator’s AI: an integer from 5 to 300, 30 by default (API-AI-RELAY R-2, R-14)',
    });
    const plusLimit = new ssm.StringParameter(this, 'DailyLimitPlus', {
      parameterName: `/yorisoi-ai-relay/${config.name}/daily-limit-plus`,
      stringValue: String(config.plusLimit),
      description: 'Calls a day per subscription on たっぷりプラン: an integer from 5 to 300, 200 by default (API-AI-RELAY R-2, R-14)',
    });
    const monthlyBudget = new ssm.StringParameter(this, 'MonthlyBudget', {
      parameterName: `/yorisoi-ai-relay/${config.name}/monthly-budget-usd`,
      stringValue: String(config.monthlyBudgetUsd),
      description: 'USD a month for the operator’s AI; the relay pauses when the month’s spend reaches it (API-AI-RELAY R-10)',
    });
    const model = new ssm.StringParameter(this, 'Model', {
      parameterName: `/yorisoi-ai-relay/${config.name}/model`,
      stringValue: config.model,
      description: `The model of the operator’s AI, one of: ${config.models.map((m) => m.id).join(', ')} (API-AI-RELAY R-5)`,
    });
    // The preparer's and the hint maker's (platform AGENT A-16), one of the same models.
    const agentModel = new ssm.StringParameter(this, 'ModelAgent', {
      parameterName: `/yorisoi-ai-relay/${config.name}/model-agent`,
      stringValue: config.agentModel,
      description: `The preparer’s model (kind agent), one of: ${config.models.map((m) => m.id).join(', ')} (API-AI-RELAY R-5)`,
    });
    const hintsModel = new ssm.StringParameter(this, 'ModelHints', {
      parameterName: `/yorisoi-ai-relay/${config.name}/model-hints`,
      stringValue: config.hintsModel,
      description: `The hint maker’s model (kind hints), one of: ${config.models.map((m) => m.id).join(', ')} (API-AI-RELAY R-5)`,
    });
    // The reviewer's model and the most rewrites after a review (platform TALK-QUALITY C-9・C-12).
    const reviewModel = new ssm.StringParameter(this, 'ModelReview', {
      parameterName: `/yorisoi-ai-relay/${config.name}/model-review`,
      stringValue: config.reviewModel,
      description: `The reviewer’s model (kind review), one of: ${config.models.map((m) => m.id).join(', ')} (API-AI-RELAY R-5)`,
    });
    const refsSwitch = new ssm.StringParameter(this, 'Refs', {
      parameterName: `/yorisoi-ai-relay/${config.name}/refs-on-request`,
      stringValue: JSON.stringify({ on: false, daily: 2000, perInstall: 100 }),
      description: 'POST /v1/refs: on (true/false), spots a day in all and per install (platform REQ-SPOT-REFERENCES F-35・F-36)',
    });
    const reviewMaxRounds = new ssm.StringParameter(this, 'ReviewMaxRounds', {
      parameterName: `/yorisoi-ai-relay/${config.name}/review-max-rounds`,
      stringValue: String(config.reviewMaxRounds),
      description: 'The most rewrites after a review: an integer from 0 (no review) to 5, 3 by default (platform TALK-QUALITY C-12)',
    });

    const installSecret =
      config.installKey === 'secret'
        ? new secrets.Secret(this, 'InstallKey', {
            description: 'Key for the hashes of install ids (API-AI-RELAY AR-2)',
            generateSecretString: { passwordLength: 64, excludePunctuation: true },
            removalPolicy: RemovalPolicy.RETAIN,
          })
        : undefined;

    const fn = new nodejs.NodejsFunction(this, 'Relay', {
      projectRoot: repoRoot,
      depsLockFilePath: `${repoRoot}package-lock.json`,
      entry: `${repoRoot}api/src/relay/handler.ts`,
      runtime: lambda.Runtime.NODEJS_22_X,
      architecture: lambda.Architecture.ARM_64,
      bundling: { format: nodejs.OutputFormat.ESM, target: 'node22', minify: true, sourceMap: true },
      memorySize: 512,
      // A narration takes a few seconds; the API waits at most 29.
      timeout: Duration.seconds(28),
      logGroup: new logs.LogGroup(this, 'RelayLogs', {
        retention: prod ? logs.RetentionDays.ONE_MONTH : logs.RetentionDays.TWO_WEEKS,
        removalPolicy: RemovalPolicy.DESTROY,
      }),
      environment: {
        RELAY_ENV: config.name,
        TABLE_NAME: table.tableName,
        PACKAGES: config.packages.join(','),
        PARAM_DAILY_LIMIT: dailyLimit.parameterName,
        PARAM_DAILY_LIMIT_PLUS: plusLimit.parameterName,
        PARAM_MONTHLY_BUDGET: monthlyBudget.parameterName,
        PARAM_MODEL: model.parameterName,
        PARAM_MODEL_AGENT: agentModel.parameterName,
        PARAM_MODEL_HINTS: hintsModel.parameterName,
        PARAM_MODEL_REVIEW: reviewModel.parameterName,
        PARAM_REVIEW_MAX_ROUNDS: reviewMaxRounds.parameterName,
        PARAM_REFS: refsSwitch.parameterName,
        DEFAULT_MONTHLY_BUDGET_USD: String(config.monthlyBudgetUsd),
        MODELS: JSON.stringify(config.models.map(({ id, profile, price }) => ({ id, profile, price }))),
        DEFAULT_MODEL: config.model,
        DEFAULT_MODEL_AGENT: config.agentModel,
        DEFAULT_MODEL_HINTS: config.hintsModel,
        DEFAULT_MODEL_REVIEW: config.reviewModel,
        DEFAULT_REVIEW_MAX_ROUNDS: String(config.reviewMaxRounds),
        ...(installSecret ? { INSTALL_KEY_SECRET_ARN: installSecret.secretArn } : { INSTALL_KEY: randomBytes(32).toString('base64url') }),
        ...(config.integritySecretName ? { INTEGRITY_SECRET_ID: config.integritySecretName } : {}),
        PLAY_BILLING_SECRET_ID: config.playBillingSecretName,
        PLUS_PRODUCTS: config.plusProducts.join(','),
        ACCEPT_TEST_PURCHASES: String(config.acceptTestPurchases),
        NODE_OPTIONS: '--enable-source-maps',
      },
    });
    table.grantReadWriteData(fn);
    dailyLimit.grantRead(fn);
    plusLimit.grantRead(fn);
    // R-20: put in by hand (docs/operations/ai-relay.md); it holds a Google private key.
    secrets.Secret.fromSecretNameV2(this, 'PlayBillingAccount', config.playBillingSecretName).grantRead(fn);
    monthlyBudget.grantRead(fn);
    model.grantRead(fn);
    agentModel.grantRead(fn);
    hintsModel.grantRead(fn);
    reviewModel.grantRead(fn);
    reviewMaxRounds.grantRead(fn);
    refsSwitch.grantRead(fn);
    installSecret?.grantRead(fn);
    if (config.spotTiles) this.refsOnRequest(fn, config, prod);
    if (config.integritySecretName) {
      // Put in by hand (docs/operations/ai-relay.md): it holds a Google private key.
      secrets.Secret.fromSecretNameV2(this, 'IntegrityAccount', config.integritySecretName).grantRead(fn);
    }
    // R-5: the listed models only: in Tokyo, or behind a jp profile in the regions it routes to
    // (Tokyo and Osaka).
    fn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['bedrock:InvokeModel'],
        resources: config.models.flatMap((m) =>
          m.inferenceProfile
            ? [
                `arn:${this.partition}:bedrock:${this.region}:${this.account}:inference-profile/${m.profile}`,
                `arn:${this.partition}:bedrock:ap-northeast-1::foundation-model/${m.foundationModel}`,
                `arn:${this.partition}:bedrock:ap-northeast-3::foundation-model/${m.foundationModel}`,
              ]
            : [`arn:${this.partition}:bedrock:${this.region}::foundation-model/${m.foundationModel}`],
        ),
      }),
    );

    // H-9 (platform value-proposition): the per-install counts last 7 days, so each day's
    // distribution, with no install in it, is kept for a year and a month (API-AI-RELAY R-13).
    const usage = new nodejs.NodejsFunction(this, 'DailyUsage', {
      projectRoot: repoRoot,
      depsLockFilePath: `${repoRoot}package-lock.json`,
      entry: `${repoRoot}api/src/relay/usage-handler.ts`,
      runtime: lambda.Runtime.NODEJS_22_X,
      architecture: lambda.Architecture.ARM_64,
      bundling: { format: nodejs.OutputFormat.ESM, target: 'node22', minify: true, sourceMap: true },
      memorySize: 256,
      timeout: Duration.minutes(5),
      logGroup: new logs.LogGroup(this, 'DailyUsageLogs', {
        retention: logs.RetentionDays.ONE_MONTH,
        removalPolicy: RemovalPolicy.DESTROY,
      }),
      environment: {
        RELAY_ENV: config.name,
        TABLE_NAME: table.tableName,
        PARAM_DAILY_LIMIT: dailyLimit.parameterName,
        PARAM_DAILY_LIMIT_PLUS: plusLimit.parameterName,
        NODE_OPTIONS: '--enable-source-maps',
      },
    });
    table.grantReadWriteData(usage);
    dailyLimit.grantRead(usage);
    plusLimit.grantRead(usage);
    new scheduler.Schedule(this, 'DailyUsageSchedule', {
      enabled: config.scheduled,
      schedule: scheduler.ScheduleExpression.cron({ minute: '30', hour: '15' }), // 00:30 JST
      target: new targets.LambdaInvoke(usage, { input: scheduler.ScheduleTargetInput.fromObject({}) }),
      description: 'Keep yesterday’s distribution of calls per install (platform value-proposition H-9)',
    });

    const api = new apigw.RestApi(this, 'Api', {
      restApiName: `yorisoi-ai-relay-${config.name}`,
      description: 'The operator’s AI relay (platform API-AI-RELAY)',
      endpointTypes: [apigw.EndpointType.REGIONAL],
      deployOptions: { stageName: 'api', throttlingRateLimit: prod ? 100 : 10, throttlingBurstLimit: prod ? 200 : 20 },
      cloudWatchRole: false,
    });
    const integration = new apigw.LambdaIntegration(fn);
    const v1 = api.root.addResource('v1');
    const sessionResource = v1.addResource('session');
    sessionResource.addMethod('POST', integration);
    sessionResource.addResource('challenge').addMethod('POST', integration);
    v1.addResource('quota').addMethod('GET', integration);
    v1.addResource('generate').addMethod('POST', integration);
    v1.addResource('agent').addMethod('POST', integration);
    v1.addResource('plan').addMethod('POST', integration);
    v1.addResource('refs').addMethod('POST', integration);

    if (config.waf) {
      // The one web ACL of this account's environment (ARCH-001 A-28): the studio and the console attach to it.
      const hosts = [
        { rule: 'Relay', host: config.domainName },
        { rule: 'Studio', host: localMaterialsConfigs[config.name].domainName },
      ].filter((h): h is { rule: string; host: string } => !!h.host);
      const waf = sharedWebAcl(this, { env: config.name, hosts });
      new wafv2.CfnWebACLAssociation(this, 'ApiWafAssociation', { resourceArn: api.deploymentStage.stageArn, webAclArn: waf.attrArn });
    }

    // ---- what tells the operator (R-10, R-14) ----
    const alarms = new sns.Topic(this, 'Alarms', { displayName: `Yorisoi AI relay (${config.name})` });
    if (config.alarmEmail) alarms.addSubscription(new subscriptions.EmailSubscription(config.alarmEmail));
    const metric = (name: string, statistic: string) =>
      new cloudwatch.Metric({ namespace: 'YorisoiAiRelay', metricName: name, dimensionsMap: { Env: config.name }, statistic, period: Duration.minutes(5) });
    const alarm = (id: string, name: string, statistic: string, threshold: number, description: string) =>
      new cloudwatch.Alarm(this, id, {
        metric: metric(name, statistic),
        threshold,
        evaluationPeriods: 1,
        comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        alarmDescription: description,
      }).addAlarmAction(new cwActions.SnsAction(alarms));
    alarm('BudgetNear', 'SpendRatio', 'Maximum', 0.8, 'The month’s spend on the operator’s AI passed 80% of the budget (API-AI-RELAY R-10)');
    alarm('Paused', 'RelayPaused', 'Sum', 1, 'The operator’s AI is paused: the month’s budget is used up (API-AI-RELAY R-10)');
    alarm('BadSetting', 'InvalidSetting', 'Maximum', 1, 'A relay parameter is not valid; the relay uses the default: 30 calls (200 on the plus plan), budget, model or review rounds (API-AI-RELAY R-5, R-14)');
    alarm('UpstreamErrors', 'UpstreamError', 'Sum', 10, 'Bedrock failed 10 times in 5 minutes');

    // The studio reads tokens here and adds its AI's cost to the month (console DES-013 K-2, K-3).
    new ssm.StringParameter(this, 'TableNameParameter', {
      parameterName: `/yorisoi-ai-relay/${config.name}/table-name`,
      stringValue: table.tableName,
      description: 'The relay’s table, read by the studio stack (DES-013 K-3)',
    });

    restApiDomain(this, 'Relay', config.domainName, api);
    new CfnOutput(this, 'RelayUrl', { value: config.domainName ? `https://${config.domainName}/` : api.url });
    new CfnOutput(this, 'DailyLimitParameter', { value: dailyLimit.parameterName });
    new CfnOutput(this, 'MonthlyBudgetParameter', { value: monthlyBudget.parameterName });
    new CfnOutput(this, 'ModelParameter', { value: model.parameterName });
  }

  /**
   * The search for a spot's article by place (platform REQ-SPOT-REFERENCES F-30〜F-33): the batch's Python
   * (yorisoi-console tiles/, without osmium) reads the served base tile and writes the refs layer and what it kept.
   */
  private refsOnRequest(relay: lambda.Function, config: RelayConfig, prod: boolean) {
    const bucket = ssm.StringParameter.valueForStringParameter(this, `/yorisoi-spot-tiles/${config.name}/bucket`);
    const object = (key: string) => `arn:${this.partition}:s3:::${bucket}/${key}`;
    const fn = new lambda.Function(this, 'RefsOnRequest', {
      runtime: lambda.Runtime.PYTHON_3_12,
      architecture: lambda.Architecture.ARM_64,
      handler: 'on_request.handler',
      code: lambda.Code.fromAsset(`${repoRoot}tiles`, {
        exclude: ['*', '.*', '!on_request.py', '!geosearch.py', '!refs.py', '!places.py', '!isj.py', '!wikipedia.py', '!wikidata.py',
          '!municipal.py', '!events.py', '!event_rows.py'],
      }),
      memorySize: 512,
      // Six requests to Wikipedia and Wikidata; the relay waits at most 28 seconds.
      timeout: Duration.seconds(25),
      logGroup: new logs.LogGroup(this, 'RefsOnRequestLogs', {
        retention: prod ? logs.RetentionDays.ONE_MONTH : logs.RetentionDays.TWO_WEEKS,
        removalPolicy: RemovalPolicy.DESTROY,
      }),
      environment: { TILES_BUCKET: bucket },
    });
    fn.addToRolePolicy(new iam.PolicyStatement({ actions: ['s3:GetObject'], resources: [object('v1/base/*'), object('v1/refs/*'), object('_state/refs-on-request/*')] }));
    fn.addToRolePolicy(new iam.PolicyStatement({ actions: ['s3:PutObject'], resources: [object('v1/refs/*'), object('_state/refs-on-request/*')] }));
    // With ListBucket on these prefixes, a file not there yet is NoSuchKey rather than AccessDenied.
    fn.addToRolePolicy(new iam.PolicyStatement({
      actions: ['s3:ListBucket'], resources: [`arn:${this.partition}:s3:::${bucket}`],
      conditions: { StringLike: { 's3:prefix': ['v1/base/*', 'v1/refs/*', '_state/refs-on-request/*'] } },
    }));
    fn.grantInvoke(relay);
    relay.addEnvironment('REFS_FUNCTION', fn.functionName);
    new CfnOutput(this, 'RefsFunction', { value: fn.functionName });
  }
}
