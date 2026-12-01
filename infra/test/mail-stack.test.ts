import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { MailStack } from '../lib/mail-stack.js';

function template() {
  const app = new App({ context: { 'aws:cdk:bundling-stacks': [] } });
  const stack = new MailStack(app, 'Mail', {
    config: { domain: 'example.com', hostedZoneId: 'Z123', forwards: { contact: 'a@gmail.com', alerts: 'b@gmail.com' } },
    env: { region: 'ap-northeast-1', account: '123456789012' },
  });
  return Template.fromStack(stack);
}

describe('MailStack', () => {
  const t = template();

  it('sends as the domain with DKIM, MAIL FROM, SPF and DMARC (platform ADR-PRODUCTION P-4)', () => {
    t.hasResourceProperties('AWS::SES::EmailIdentity', { EmailIdentity: 'example.com', MailFromAttributes: { MailFromDomain: 'mail.example.com' } });
    t.hasResourceProperties('AWS::Route53::RecordSet', { Name: 'example.com.', Type: 'TXT', ResourceRecords: ['"v=spf1 include:amazonses.com -all"'] });
    t.hasResourceProperties('AWS::Route53::RecordSet', { Name: '_dmarc.example.com.', Type: 'TXT', ResourceRecords: ['"v=DMARC1; p=none"'] });
  });

  it('receives in Tokyo for our two addresses only, scanning, kept in S3 then forwarded (P-14)', () => {
    t.hasResourceProperties('AWS::Route53::RecordSet', { Name: 'example.com.', Type: 'MX', ResourceRecords: ['10 inbound-smtp.ap-northeast-1.amazonaws.com'] });
    t.hasResourceProperties('AWS::SES::ReceiptRule', {
      Rule: Match.objectLike({ Recipients: ['contact@example.com', 'alerts@example.com'], ScanEnabled: true, Actions: [Match.objectLike({ S3Action: Match.anyValue() }), Match.objectLike({ LambdaAction: Match.objectLike({ InvocationType: 'Event' }) })] }),
    });
    t.hasResourceProperties('AWS::S3::Bucket', { LifecycleConfiguration: { Rules: [Match.objectLike({ ExpirationInDays: 30 })] } });
    t.hasResourceProperties('AWS::Lambda::Function', {
      Environment: { Variables: Match.objectLike({ FORWARDS: JSON.stringify({ 'contact@example.com': 'a@gmail.com', 'alerts@example.com': 'b@gmail.com' }) }) },
    });
  });

  it('verifies the forwarding Gmail addresses, for while SES is in the sandbox', () => {
    for (const address of ['a@gmail.com', 'b@gmail.com']) t.hasResourceProperties('AWS::SES::EmailIdentity', { EmailIdentity: address });
  });

  it('has one IAM user, for SMTP, that can send only as contact@ (P-14, AC-1)', () => {
    t.resourceCountIs('AWS::IAM::User', 1);
    t.resourceCountIs('AWS::IAM::AccessKey', 0);
    t.hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: { Statement: [{ Action: 'ses:SendRawEmail', Effect: 'Allow', Resource: '*', Condition: { StringEquals: { 'ses:FromAddress': 'contact@example.com' } } }] },
    });
  });

  it('sends on only from our own addresses', () => {
    expect(JSON.stringify(t.findResources('AWS::IAM::Policy'))).toContain('"ses:FromAddress":["contact@example.com","alerts@example.com"]');
  });
});
