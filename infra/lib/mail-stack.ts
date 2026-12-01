import { Duration, RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as nodejs from 'aws-cdk-lib/aws-lambda-nodejs';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as route53 from 'aws-cdk-lib/aws-route53';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as ses from 'aws-cdk-lib/aws-ses';
import * as sesActions from 'aws-cdk-lib/aws-ses-actions';
import * as cr from 'aws-cdk-lib/custom-resources';
import type { Construct } from 'constructs';
import { PROD_DOMAIN } from './domain.js';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));

export interface MailConfig {
  /** The production domain, registered in Route 53 in this account (platform ADR-PRODUCTION P-3). */
  readonly domain: string;
  readonly hostedZoneId: string;
  /** Our address's local part → the Gmail it is read in (P-4, P-14). */
  readonly forwards: Record<string, string>;
}

export const mailConfig: MailConfig = {
  domain: PROD_DOMAIN.zoneName,
  hostedZoneId: PROD_DOMAIN.hostedZoneId,
  // contact@: reports and rights claims, read where `contact` was. alerts@: where the development alarms go.
  forwards: { contact: 'duwenji@gmail.com', alerts: 'tofumiyoshi@gmail.com' },
};

const RULE_SET = 'yorisoi-mail';
const PREFIX = 'inbound/';
/** The address replies are sent from. */
const SMTP_LOCAL = 'contact';

export interface MailStackProps extends StackProps {
  readonly config: MailConfig;
}

/**
 * The domain's mail (platform ADR-PRODUCTION P-4, P-14): SES sends as the domain (DKIM, a MAIL FROM
 * subdomain, SPF, DMARC), and receives for our addresses only, keeping each message 30 days in S3 and
 * sending it on to the Gmail behind the address. The forwarding Gmail addresses are verified identities
 * too, so forwarding works while SES is still in the sandbox.
 */
export class MailStack extends Stack {
  constructor(scope: Construct, id: string, props: MailStackProps) {
    super(scope, id, props);
    const { domain, forwards } = props.config;
    const zone = route53.HostedZone.fromHostedZoneAttributes(this, 'Zone', { hostedZoneId: props.config.hostedZoneId, zoneName: domain });

    // Sending: DKIM records and the MAIL FROM subdomain's MX and SPF are written into the zone.
    new ses.EmailIdentity(this, 'Domain', { identity: ses.Identity.publicHostedZone(zone), mailFromDomain: `mail.${domain}` });
    new route53.TxtRecord(this, 'Spf', { zone, values: ['v=spf1 include:amazonses.com -all'] });
    new route53.TxtRecord(this, 'Dmarc', { zone, recordName: '_dmarc', values: ['v=DMARC1; p=none'] });
    const targets = [...new Set(Object.values(forwards))];
    targets.forEach((address, i) => new ses.EmailIdentity(this, `Forward${i}`, { identity: ses.Identity.email(address) }));

    // Receiving.
    new route53.MxRecord(this, 'Mx', { zone, values: [{ priority: 10, hostName: `inbound-smtp.${this.region}.amazonaws.com` }] });
    const bucket = new s3.Bucket(this, 'Inbound', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      removalPolicy: RemovalPolicy.RETAIN,
      lifecycleRules: [{ expiration: Duration.days(30) }],
    });
    const addresses = Object.keys(forwards).map((local) => `${local}@${domain}`);
    const forward = new nodejs.NodejsFunction(this, 'Forward', {
      projectRoot: repoRoot,
      depsLockFilePath: `${repoRoot}package-lock.json`,
      entry: `${repoRoot}api/src/mail/handler.ts`,
      runtime: lambda.Runtime.NODEJS_22_X,
      architecture: lambda.Architecture.ARM_64,
      bundling: { format: nodejs.OutputFormat.ESM, target: 'node22', minify: true, sourceMap: true },
      memorySize: 256,
      timeout: Duration.seconds(30),
      logGroup: new logs.LogGroup(this, 'ForwardLogs', { retention: logs.RetentionDays.ONE_MONTH, removalPolicy: RemovalPolicy.DESTROY }),
      environment: {
        BUCKET: bucket.bucketName,
        PREFIX,
        FORWARDS: JSON.stringify(Object.fromEntries(Object.entries(forwards).map(([local, to]) => [`${local}@${domain}`, to]))),
      },
    });
    bucket.grantRead(forward, `${PREFIX}*`);
    forward.addToRolePolicy(new iam.PolicyStatement({
      actions: ['ses:SendEmail', 'ses:SendRawEmail'],
      resources: [`arn:${this.partition}:ses:${this.region}:${this.account}:identity/*`],
      conditions: { StringEquals: { 'ses:FromAddress': addresses } },
    }));

    // Replying as contact@ from Gmail (“Send mail as”) through SES SMTP. The account's only IAM user
    // (platform ADR-PRODUCTION P-14, AC-1); its key is made with the CLI and kept only in Gmail.
    const smtp = new iam.User(this, 'SmtpContact', { userName: `yorisoi-smtp-${SMTP_LOCAL}` });
    smtp.addToPolicy(new iam.PolicyStatement({
      actions: ['ses:SendRawEmail'],
      resources: ['*'],
      conditions: { StringEquals: { 'ses:FromAddress': `${SMTP_LOCAL}@${domain}` } },
    }));

    // Only our addresses are accepted; mail to anything else at the domain is refused.
    new ses.ReceiptRuleSet(this, 'RuleSet', {
      receiptRuleSetName: RULE_SET,
      rules: [{
        receiptRuleName: 'forward',
        recipients: addresses,
        scanEnabled: true,
        actions: [
          new sesActions.S3({ bucket, objectKeyPrefix: PREFIX }),
          new sesActions.Lambda({ function: forward, invocationType: sesActions.LambdaInvocationType.EVENT }),
        ],
      }],
    });
    // One rule set is active per account and region; this makes it ours, and none when the stack goes.
    new cr.AwsCustomResource(this, 'ActiveRuleSet', {
      onCreate: { service: 'SES', action: 'setActiveReceiptRuleSet', parameters: { RuleSetName: RULE_SET }, physicalResourceId: cr.PhysicalResourceId.of(RULE_SET) },
      onUpdate: { service: 'SES', action: 'setActiveReceiptRuleSet', parameters: { RuleSetName: RULE_SET }, physicalResourceId: cr.PhysicalResourceId.of(RULE_SET) },
      onDelete: { service: 'SES', action: 'setActiveReceiptRuleSet', parameters: {} },
      policy: cr.AwsCustomResourcePolicy.fromStatements([new iam.PolicyStatement({ actions: ['ses:SetActiveReceiptRuleSet'], resources: ['*'] })]),
      installLatestAwsSdk: false,
    });
  }
}
