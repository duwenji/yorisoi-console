import { Duration, RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib';
import * as budgets from 'aws-cdk-lib/aws-budgets';
import * as cloudtrail from 'aws-cdk-lib/aws-cloudtrail';
import * as events from 'aws-cdk-lib/aws-events';
import * as eventTargets from 'aws-cdk-lib/aws-events-targets';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as subscriptions from 'aws-cdk-lib/aws-sns-subscriptions';
import type { Construct } from 'constructs';

/** The region that holds the account's trail and budgets; us-east-1 gets only what is sent there. */
export const HOME_REGION = 'ap-northeast-1';

export interface AccountGuardProps extends StackProps {
  /** Where every notice goes: `alerts@` once the domain's mail is up (platform ADR-PRODUCTION P-4). */
  readonly alertEmail: string;
}

/**
 * What watches the whole account, development and production alike (platform ADR-PRODUCTION P-2, P-9, P-15).
 * In Tokyo: the trail, the budgets, and notices of GuardDuty's and IAM Access Analyzer's findings.
 * In us-east-1: notices of the root user and of IAM changes, which are delivered there.
 * GuardDuty, Access Analyzer and S3 Block Public Access themselves are turned on with the CLI (docs/operations/deploy.md).
 */
export class AccountGuardStack extends Stack {
  constructor(scope: Construct, id: string, props: AccountGuardProps) {
    super(scope, id, props);
    const home = props.env?.region === HOME_REGION;

    const alerts = new sns.Topic(this, 'Alerts', { displayName: 'Yorisoi account' });
    alerts.addSubscription(new subscriptions.EmailSubscription(props.alertEmail));
    const notify = (rule: string, description: string, pattern: events.EventPattern, message: events.RuleTargetInput) =>
      new events.Rule(this, rule, { description, eventPattern: pattern, targets: [new eventTargets.SnsTopic(alerts, { message })] });

    if (home) {
      // Changes to the resources, kept a year (P-2 ③). Reads are not kept: the first copy of write events is free.
      const bucket = new s3.Bucket(this, 'TrailBucket', {
        blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
        encryption: s3.BucketEncryption.S3_MANAGED,
        enforceSSL: true,
        removalPolicy: RemovalPolicy.RETAIN,
        lifecycleRules: [{ expiration: Duration.days(365) }],
      });
      new cloudtrail.Trail(this, 'Trail', {
        trailName: 'yorisoi-account',
        bucket,
        isMultiRegionTrail: true,
        includeGlobalServiceEvents: true,
        enableFileValidation: true,
        managementEvents: cloudtrail.ReadWriteType.WRITE_ONLY,
      });

      // P-9: production by its tag, and the whole account. 80% spent, or 100% forecast.
      const budget = (id: string, name: string, monthlyUsd: number, costFilters?: Record<string, string[]>) =>
        new budgets.CfnBudget(this, id, {
          budget: { budgetName: name, budgetType: 'COST', timeUnit: 'MONTHLY', budgetLimit: { amount: monthlyUsd, unit: 'USD' }, ...(costFilters ? { costFilters } : {}) },
          notificationsWithSubscribers: [
            { notification: { notificationType: 'ACTUAL', comparisonOperator: 'GREATER_THAN', threshold: 80, thresholdType: 'PERCENTAGE' }, subscribers: [{ subscriptionType: 'EMAIL', address: props.alertEmail }] },
            { notification: { notificationType: 'FORECASTED', comparisonOperator: 'GREATER_THAN', threshold: 100, thresholdType: 'PERCENTAGE' }, subscribers: [{ subscriptionType: 'EMAIL', address: props.alertEmail }] },
          ],
        });
      budget('ProdBudget', 'yorisoi-prod', 60, { TagKeyValue: ['user:environment$prod'] });
      budget('AccountBudget', 'yorisoi-account', 80);

      // P-15 ⑤: GuardDuty's findings of medium severity and above.
      notify('GuardDutyFindings', 'GuardDuty found something of medium severity or above (platform ADR-PRODUCTION P-15)',
        { source: ['aws.guardduty'], detailType: ['GuardDuty Finding'], detail: { severity: [{ numeric: ['>=', 4] }] } },
        events.RuleTargetInput.fromText(`GuardDuty: ${events.EventField.fromPath('$.detail.title')} (severity ${events.EventField.fromPath('$.detail.severity')}, ${events.EventField.fromPath('$.detail.type')}). ${events.EventField.fromPath('$.detail.description')}`));
      // P-15 ②: something reachable from outside the account.
      notify('AccessAnalyzerFindings', 'IAM Access Analyzer found access from outside the account (platform ADR-PRODUCTION P-15)',
        { source: ['aws.access-analyzer'], detailType: ['Access Analyzer Finding'], detail: { status: ['ACTIVE'] } },
        events.RuleTargetInput.fromText(`Access Analyzer: ${events.EventField.fromPath('$.detail.resourceType')} ${events.EventField.fromPath('$.detail.resource')} can be reached by ${events.EventField.fromPath('$.detail.principal')}.`));
    } else {
      // P-15 ③: the root user signs in or calls anything.
      notify('RootUsed', 'The root user signed in or made a call (platform ADR-PRODUCTION P-15)',
        { detailType: ['AWS Console Sign In via CloudTrail', 'AWS API Call via CloudTrail'], detail: { userIdentity: { type: ['Root'] } } },
        events.RuleTargetInput.fromText(`Root user: ${events.EventField.fromPath('$.detail.eventName')} from ${events.EventField.fromPath('$.detail.sourceIPAddress')} at ${events.EventField.fromPath('$.detail.eventTime')}.`));
      // P-15 ③: IAM changed by a person (SSO); the changes CloudFormation makes through the CDK roles are left out.
      notify('IamChanged', 'IAM was changed outside a CDK deployment (platform ADR-PRODUCTION P-15)',
        {
          source: ['aws.iam'],
          detailType: ['AWS API Call via CloudTrail'],
          detail: {
            readOnly: [false],
            userIdentity: { type: ['AssumedRole'], sessionContext: { sessionIssuer: { userName: [{ 'anything-but': { prefix: 'cdk-' } }] } } },
          },
        },
        events.RuleTargetInput.fromText(`IAM: ${events.EventField.fromPath('$.detail.eventName')} by ${events.EventField.fromPath('$.detail.userIdentity.arn')} at ${events.EventField.fromPath('$.detail.eventTime')}.`));
    }
  }
}
