import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { AccountGuardStack } from '../lib/account-guard-stack.js';

function template(region: string) {
  const app = new App();
  const stack = new AccountGuardStack(app, `Guard-${region}`, { alertEmail: 'alerts@example.com', env: { region, account: '123456789012' } });
  return Template.fromStack(stack);
}

describe('AccountGuardStack', () => {
  const home = template('ap-northeast-1');
  const usEast1 = template('us-east-1');

  it('keeps the changes in every region with validation, in Tokyo only (platform ADR-PRODUCTION P-2 ③)', () => {
    home.hasResourceProperties('AWS::CloudTrail::Trail', { IsMultiRegionTrail: true, IncludeGlobalServiceEvents: true, EnableLogFileValidation: true });
    home.hasResource('AWS::S3::Bucket', { DeletionPolicy: 'Retain' });
    usEast1.resourceCountIs('AWS::CloudTrail::Trail', 0);
  });

  it('budgets production by its tag and the whole account (P-9)', () => {
    home.hasResourceProperties('AWS::Budgets::Budget', { Budget: Match.objectLike({ BudgetLimit: { Amount: 60, Unit: 'USD' }, CostFilters: { TagKeyValue: ['user:environment$prod'] } }) });
    home.hasResourceProperties('AWS::Budgets::Budget', { Budget: Match.objectLike({ BudgetName: 'yorisoi-account', BudgetLimit: { Amount: 80, Unit: 'USD' } }) });
    usEast1.resourceCountIs('AWS::Budgets::Budget', 0);
  });

  it('sends every notice to the one address (P-15)', () => {
    for (const t of [home, usEast1]) t.hasResourceProperties('AWS::SNS::Subscription', { Protocol: 'email', Endpoint: 'alerts@example.com' });
    home.hasResourceProperties('AWS::Events::Rule', { EventPattern: Match.objectLike({ source: ['aws.guardduty'] }) });
    home.hasResourceProperties('AWS::Events::Rule', { EventPattern: Match.objectLike({ source: ['aws.access-analyzer'] }) });
    usEast1.hasResourceProperties('AWS::Events::Rule', { EventPattern: Match.objectLike({ detail: { userIdentity: { type: ['Root'] } } }) });
  });

  it('leaves out the IAM changes CloudFormation makes through the CDK roles (P-15 ③)', () => {
    const rules = JSON.stringify(usEast1.findResources('AWS::Events::Rule'));
    expect(rules).toContain('"anything-but":{"prefix":"cdk-"}');
  });
});
