import { Annotations, CfnOutput, Duration, RemovalPolicy, Stack, TimeZone, type StackProps } from 'aws-cdk-lib';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as cloudwatchActions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecrAssets from 'aws-cdk-lib/aws-ecr-assets';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as events from 'aws-cdk-lib/aws-events';
import * as eventTargets from 'aws-cdk-lib/aws-events-targets';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as scheduler from 'aws-cdk-lib/aws-scheduler';
import * as schedulerTargets from 'aws-cdk-lib/aws-scheduler-targets';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import * as subscriptions from 'aws-cdk-lib/aws-sns-subscriptions';
import type { Construct } from 'constructs';
import { aliasToCloudFront, cloudFrontDomain } from './domain.js';
import { fileURLToPath } from 'node:url';
import type { TilesConfig } from './tiles-config.js';

const tilesDir = fileURLToPath(new URL('../../tiles/', import.meta.url));

export interface TilesStackProps extends StackProps {
  config: TilesConfig;
}

/**
 * The operator's spot tiles (platform API-SPOT-TILES S-6, S-7): a stack of its own, apart from the
 * console and the AI relay. A bucket served by CloudFront without access logs (S-12), and a weekly
 * Fargate task that makes the tiles from Geofabrik's extract of Japan and puts the changed ones in
 * the bucket (`tiles/`). An hourly Lambda puts the season's observations from JMA's public data in the
 * same bucket (platform AGENT A-27, `tiles/season_obs.py`).
 */
export class TilesStack extends Stack {
  constructor(scope: Construct, id: string, props: TilesStackProps) {
    super(scope, id, props);
    const { config } = props;

    const bucket = new s3.Bucket(this, 'Tiles', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      removalPolicy: config.retainTiles ? RemovalPolicy.RETAIN : RemovalPolicy.DESTROY,
      autoDeleteObjects: !config.retainTiles,
    });

    // LIST lets S3 answer 404 for a tile outside the range, as API-SPOT-TILES asks, not 403.
    const distribution = new cloudfront.Distribution(this, 'Cdn', {
      comment: `Yorisoi spot tiles (${config.name})`,
      defaultBehavior: {
        origin: origins.S3BucketOrigin.withOriginAccessControl(bucket, {
          originAccessLevels: [cloudfront.AccessLevel.READ, cloudfront.AccessLevel.LIST],
        }),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.HTTPS_ONLY,
        allowedMethods: cloudfront.AllowedMethods.ALLOW_GET_HEAD,
        cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
      },
      // The bucket's root would list its keys; show the license there instead.
      defaultRootObject: 'LICENSE.txt',
      ...cloudFrontDomain(this, 'Cdn', config.domainName),
      priceClass: cloudfront.PriceClass.PRICE_CLASS_200,
      enableLogging: false,
    });
    Annotations.of(distribution).acknowledgeWarning(
      '@aws-cdk/aws-cloudfront-origins:listBucketSecurityRisk',
      'The root shows LICENSE.txt; the keys are the tiles, all public',
    );

    // ---- the weekly batch ----
    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 2,
      natGateways: 0,
      subnetConfiguration: [{ name: 'public', subnetType: ec2.SubnetType.PUBLIC }],
    });
    const cluster = new ecs.Cluster(this, 'Cluster', { vpc });
    const securityGroup = new ec2.SecurityGroup(this, 'BatchSecurityGroup', { vpc, description: 'The spot tiles batch: out only', allowAllOutbound: true });
    const task = new ecs.FargateTaskDefinition(this, 'Batch', {
      cpu: config.cpu,
      memoryLimitMiB: config.memoryMiB,
      ephemeralStorageGiB: config.diskGiB,
      runtimePlatform: { cpuArchitecture: ecs.CpuArchitecture.X86_64, operatingSystemFamily: ecs.OperatingSystemFamily.LINUX },
    });
    const container = task.addContainer('make', {
      // Built for x86-64 Fargate, whatever machine deploys it.
      image: ecs.ContainerImage.fromAsset(tilesDir, { platform: ecrAssets.Platform.LINUX_AMD64 }),
      logging: ecs.LogDrivers.awsLogs({
        streamPrefix: 'tiles',
        logGroup: new logs.LogGroup(this, 'BatchLogs', { retention: logs.RetentionDays.ONE_MONTH, removalPolicy: RemovalPolicy.DESTROY }),
      }),
      environment: {
        BUCKET: bucket.bucketName,
        DISTRIBUTION_ID: distribution.distributionId,
        EXTRACT: config.extract,
        ...(config.bbox ? { BBOX: config.bbox.join(',') } : {}),
        ...(config.prefectures ? { PREFECTURES: config.prefectures.join(' ') } : {}),
      },
    });
    bucket.grantReadWrite(task.taskRole);
    bucket.grantDelete(task.taskRole);
    task.taskRole.addToPrincipalPolicy(
      new iam.PolicyStatement({
        actions: ['cloudfront:CreateInvalidation'],
        resources: [`arn:${this.partition}:cloudfront::${this.account}:distribution/${distribution.distributionId}`],
      }),
    );

    new scheduler.Schedule(this, 'Weekly', {
      description: 'Make the spot tiles from the week’s OpenStreetMap (API-SPOT-TILES S-5)',
      enabled: config.scheduled,
      schedule: scheduler.ScheduleExpression.cron({ minute: '0', hour: config.schedule.hour, weekDay: config.schedule.weekDay, timeZone: TimeZone.ASIA_TOKYO }),
      target: new schedulerTargets.EcsRunFargateTask(cluster, {
        taskDefinition: task,
        assignPublicIp: true,
        vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
        securityGroups: [securityGroup],
      }),
    });

    // ---- the ledger's candidates, once a year (platform AGENT A-22) ----
    // The same image: Wikidata's official sites, the machine check and the feeds or lists to read, for
    // the operator's screen. An AI ranks the list pages by their numbers only.
    const ledgerModel = 'qwen.qwen3-235b-a22b-2507-v1:0';
    const ledgerTask = new ecs.FargateTaskDefinition(this, 'Ledger', {
      cpu: 512,
      memoryLimitMiB: 1024,
      runtimePlatform: { cpuArchitecture: ecs.CpuArchitecture.X86_64, operatingSystemFamily: ecs.OperatingSystemFamily.LINUX },
    });
    ledgerTask.addContainer('candidates', {
      image: ecs.ContainerImage.fromAsset(tilesDir, { platform: ecrAssets.Platform.LINUX_AMD64 }),
      command: ['python', '/app/ledger_candidates.py'],
      logging: ecs.LogDrivers.awsLogs({
        streamPrefix: 'ledger',
        logGroup: new logs.LogGroup(this, 'LedgerLogs', { retention: logs.RetentionDays.ONE_MONTH, removalPolicy: RemovalPolicy.DESTROY }),
      }),
      environment: { BUCKET: bucket.bucketName, LEDGER_MODEL: ledgerModel },
    });
    bucket.grantReadWrite(ledgerTask.taskRole);
    ledgerTask.taskRole.addToPrincipalPolicy(
      new iam.PolicyStatement({
        actions: ['bedrock:InvokeModel'],
        resources: [`arn:${this.partition}:bedrock:${this.region}::foundation-model/${ledgerModel}`],
      }),
    );
    new scheduler.Schedule(this, 'Yearly', {
      description: "Make the ledger's candidates again (AGENT A-22); the operator decides each row",
      enabled: config.scheduled,
      schedule: scheduler.ScheduleExpression.cron({ minute: '0', hour: '4', day: '1', month: '4', timeZone: TimeZone.ASIA_TOKYO }),
      target: new schedulerTargets.EcsRunFargateTask(cluster, {
        taskDefinition: ledgerTask,
        assignPublicIp: true,
        vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
        securityGroups: [securityGroup],
      }),
    });

    // A batch that fails, or refuses to publish because the tiles dropped (exit 2), tells the operator.
    const alarms = new sns.Topic(this, 'Alarms', { displayName: `Yorisoi spot tiles (${config.name})` });
    if (config.alarmEmail) alarms.addSubscription(new subscriptions.EmailSubscription(config.alarmEmail));
    // The week's summary of the local events goes to the same address (platform REQ-LOCAL-EVENTS F-21).
    container.addEnvironment('TOPIC_ARN', alarms.topicArn);
    alarms.grantPublish(task.taskRole);
    new events.Rule(this, 'BatchFailed', {
      description: 'The spot tiles batch stopped with an error; the previous tiles stay',
      eventPattern: {
        source: ['aws.ecs'],
        detailType: ['ECS Task State Change'],
        detail: {
          clusterArn: [cluster.clusterArn],
          lastStatus: ['STOPPED'],
          containers: { exitCode: [{ 'anything-but': 0 }] },
        },
      },
      targets: [new eventTargets.SnsTopic(alarms)],
    });

    // ---- the season's observations, hourly (platform AGENT A-27) ----
    // JMA's long feed changes every hour; a telegram once fetched is never fetched again.
    const seasonObs = new lambda.Function(this, 'SeasonObs', {
      description: "The season's observations from JMA's 防災情報 XML and 初冠雪 page (AGENT A-27)",
      runtime: lambda.Runtime.PYTHON_3_12,
      architecture: lambda.Architecture.ARM_64,
      handler: 'season_obs.handler',
      code: lambda.Code.fromAsset(tilesDir, { exclude: ['*', '!season_obs.py'] }),
      memorySize: 256,
      timeout: Duration.minutes(3),
      environment: { BUCKET: bucket.bucketName, DISTRIBUTION_ID: distribution.distributionId },
      logGroup: new logs.LogGroup(this, 'SeasonObsLogs', { retention: logs.RetentionDays.ONE_MONTH, removalPolicy: RemovalPolicy.DESTROY }),
    });
    bucket.grantReadWrite(seasonObs);
    seasonObs.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['cloudfront:CreateInvalidation'],
        resources: [`arn:${this.partition}:cloudfront::${this.account}:distribution/${distribution.distributionId}`],
      }),
    );
    new scheduler.Schedule(this, 'Hourly', {
      description: "Read JMA's long feed for the season's observations (AGENT A-27)",
      enabled: config.scheduled,
      schedule: scheduler.ScheduleExpression.cron({ minute: '17', timeZone: TimeZone.ASIA_TOKYO }),
      target: new schedulerTargets.LambdaInvoke(seasonObs, {}),
    });
    // Three hours in a row failing tells the operator; one failed hour is read again the next.
    new cloudwatch.Alarm(this, 'SeasonObsFailing', {
      alarmDescription: "The season's observations failed three hours in a row; the apps keep the last file",
      metric: seasonObs.metricErrors({ period: Duration.hours(1), statistic: 'Sum' }),
      threshold: 1,
      evaluationPeriods: 3,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    }).addAlarmAction(new cloudwatchActions.SnsAction(alarms));

    // ---- a spot's article looked for by place, for the relay and the console (platform REQ-SPOT-REFERENCES F-30〜F-37) ----
    // The batch's Python without osmium: reads the served base tile, writes the refs layer and what it kept.
    const refsOnRequest = new lambda.Function(this, 'RefsOnRequest', {
      description: "A spot's Wikipedia article looked for by place, on an app's request (REQ-SPOT-REFERENCES F-26・F-29〜F-37)",
      runtime: lambda.Runtime.PYTHON_3_12,
      architecture: lambda.Architecture.ARM_64,
      handler: 'on_request.handler',
      code: lambda.Code.fromAsset(tilesDir, {
        exclude: ['*', '.*', '!on_request.py', '!geosearch.py', '!refs.py', '!places.py', '!isj.py', '!wikipedia.py', '!wikidata.py',
          '!municipal.py', '!events.py', '!event_rows.py'],
      }),
      memorySize: 512,
      // Six requests to Wikipedia and Wikidata; the relay waits at most 28 seconds.
      timeout: Duration.seconds(25),
      environment: { TILES_BUCKET: bucket.bucketName },
      logGroup: new logs.LogGroup(this, 'RefsOnRequestLogs', { retention: logs.RetentionDays.ONE_MONTH, removalPolicy: RemovalPolicy.DESTROY }),
    });
    bucket.grantRead(refsOnRequest, 'v1/base/*');
    bucket.grantReadWrite(refsOnRequest, 'v1/refs/*');
    bucket.grantReadWrite(refsOnRequest, '_state/refs-on-request/*');
    // With ListBucket, a file not there yet is NoSuchKey rather than AccessDenied.
    refsOnRequest.addToRolePolicy(new iam.PolicyStatement({
      actions: ['s3:ListBucket'], resources: [bucket.bucketArn],
      conditions: { StringLike: { 's3:prefix': ['v1/base/*', 'v1/refs/*', '_state/refs-on-request/*'] } },
    }));
    new ssm.StringParameter(this, 'RefsFunctionParam', { parameterName: `/yorisoi-spot-tiles/${config.name}/refs-function`, stringValue: refsOnRequest.functionName });

    // For the console, which delivers the ledger and the exclusion list here (console DES-015 W-12).
    new ssm.StringParameter(this, 'BucketParam', { parameterName: `/yorisoi-spot-tiles/${config.name}/bucket`, stringValue: bucket.bucketName });
    new ssm.StringParameter(this, 'DistributionParam', { parameterName: `/yorisoi-spot-tiles/${config.name}/distribution-id`, stringValue: distribution.distributionId });

    aliasToCloudFront(this, 'Cdn', config.domainName, distribution);
    new CfnOutput(this, 'TilesUrl', { value: `https://${config.domainName ?? distribution.distributionDomainName}/` });
    new CfnOutput(this, 'BucketName', { value: bucket.bucketName });
    new CfnOutput(this, 'DistributionId', { value: distribution.distributionId });
    new CfnOutput(this, 'ClusterName', { value: cluster.clusterName });
    new CfnOutput(this, 'SeasonObsFunction', { value: seasonObs.functionName });
    new CfnOutput(this, 'RefsFunction', { value: refsOnRequest.functionName });
    new CfnOutput(this, 'TaskDefinition', { value: task.taskDefinitionArn });
    new CfnOutput(this, 'LedgerTaskDefinition', { value: ledgerTask.taskDefinitionArn });
    new CfnOutput(this, 'Subnets', { value: vpc.publicSubnets.map((s) => s.subnetId).join(',') });
    new CfnOutput(this, 'SecurityGroup', { value: securityGroup.securityGroupId });
  }
}
