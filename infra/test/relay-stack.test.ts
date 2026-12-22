import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { relayConfigs } from '../lib/relay-config.js';
import { RelayStack } from '../lib/relay-stack.js';

function template(name: 'dev' | 'prod') {
  // Skip bundling the Lambda code; tests look at the resources, not the bundle.
  const app = new App({ context: { 'aws:cdk:bundling-stacks': [] } });
  const stack = new RelayStack(app, `Relay-${name}`, { config: relayConfigs[name], env: { region: 'ap-northeast-1', account: '123456789012' } });
  return Template.fromStack(stack);
}

describe('RelayStack', () => {
  const prod = template('prod');
  const dev = template('dev');

  it('checks たっぷりプラン on POST /v1/plan, testers’ purchases on development only (API-AI-RELAY R-15, R-19)', () => {
    prod.hasResourceProperties('AWS::ApiGateway::Resource', { PathPart: 'plan' });
    prod.hasResourceProperties('AWS::Lambda::Function', {
      Environment: { Variables: Match.objectLike({ PLAY_BILLING_SECRET_ID: 'yorisoi-ai-relay/prod/play-billing', PLUS_PRODUCTS: 'plus', ACCEPT_TEST_PURCHASES: 'false' }) },
    });
    dev.hasResourceProperties('AWS::Lambda::Function', { Environment: { Variables: Match.objectLike({ ACCEPT_TEST_PURCHASES: 'true' }) } });
  });

  it('keeps each day’s distribution of calls, at 00:30 JST, in production; by hand in development (H-9, ARCH-001)', () => {
    prod.hasResourceProperties('AWS::Scheduler::Schedule', { ScheduleExpression: 'cron(30 15 * * ? *)', State: 'ENABLED' });
    dev.hasResourceProperties('AWS::Scheduler::Schedule', { ScheduleExpression: 'cron(30 15 * * ? *)', State: 'DISABLED' });
    for (const t of [prod, dev]) {
      t.hasResourceProperties('AWS::Lambda::Function', {
        Environment: { Variables: Match.objectLike({ PARAM_DAILY_LIMIT: Match.anyValue(), TABLE_NAME: Match.anyValue() }) },
        Timeout: 300,
      });
    }
  });

  it('calls only the listed models in Japan, the speaker starting with Qwen3 in Tokyo (API-AI-RELAY R-5)', () => {
    const policies = JSON.stringify(prod.findResources('AWS::IAM::Policy'));
    for (const name of [':bedrock:ap-northeast-1::foundation-model/deepseek.v3.2', 'inference-profile/jp.anthropic.claude-haiku-4-5-20251001-v1:0', 'ap-northeast-3::foundation-model/anthropic.claude-haiku-4-5']) {
      expect(policies).toContain(name);
    }
    expect(policies).not.toContain('ap-northeast-3::foundation-model/deepseek');
    expect(policies).not.toMatch(/bedrock:\*|"bedrock:InvokeModel","Resource":"\*"/);
    prod.hasResourceProperties('AWS::Lambda::Function', {
      Environment: { Variables: Match.objectLike({ DEFAULT_MODEL: 'qwen3-235b', INTEGRITY_SECRET_ID: 'yorisoi-ai-relay/prod/play-integrity' }) },
    });
    prod.hasResourceProperties('AWS::SSM::Parameter', { Name: '/yorisoi-ai-relay/prod/model', Value: 'qwen3-235b' });
  });

  it('keeps the daily limit and the budget in Parameter Store (R-14)', () => {
    prod.hasResourceProperties('AWS::SSM::Parameter', { Name: '/yorisoi-ai-relay/prod/daily-limit', Value: '30' });
    prod.hasResourceProperties('AWS::SSM::Parameter', { Name: '/yorisoi-ai-relay/prod/daily-limit-plus', Value: '200' });
    prod.hasResourceProperties('AWS::SSM::Parameter', { Name: '/yorisoi-ai-relay/prod/monthly-budget-usd' });
  });

  it('has the seven operations of API-AI-RELAY, the preparer’s, the plan’s and the refs’ included (platform AGENT A-45, R-15)', () => {
    const methods = Object.values(prod.findResources('AWS::ApiGateway::Method')).map((m) => m.Properties.HttpMethod).sort();
    expect(methods).toEqual(['GET', 'POST', 'POST', 'POST', 'POST', 'POST', 'POST']);
  });

  it('looks for spots’ articles with the batch’s Python, off to start with, writing only the refs layer and its record (REQ-SPOT-REFERENCES F-30〜F-36)', () => {
    for (const t of [dev, prod]) {
      t.hasResourceProperties('AWS::Lambda::Function', { Handler: 'on_request.handler', Runtime: 'python3.12', Timeout: 25 });
      t.hasResourceProperties('AWS::SSM::Parameter', { Value: JSON.stringify({ on: false, daily: 2000, perInstall: 100 }) });
      const puts = Object.values(t.findResources('AWS::IAM::Policy'))
        .flatMap((p) => p.Properties.PolicyDocument.Statement)
        .filter((s: { Action: unknown }) => s.Action === 's3:PutObject');
      expect(JSON.stringify(puts)).toContain('/v1/refs/*');
      expect(JSON.stringify(puts)).toContain('/_state/refs-on-request/*');
      expect(JSON.stringify(puts)).not.toContain('/v1/base/*');
    }
  });

  it('chooses a model per use: Qwen3 235B for the preparer and Kimi K2.5 for hints, in Tokyo (AGENT A-16)', () => {
    prod.hasResourceProperties('AWS::SSM::Parameter', { Name: '/yorisoi-ai-relay/prod/model-agent', Value: 'qwen3-235b' });
    prod.hasResourceProperties('AWS::SSM::Parameter', { Name: '/yorisoi-ai-relay/prod/model-hints', Value: 'kimi-k2-5' });
    prod.hasResourceProperties('AWS::Lambda::Function', {
      Environment: { Variables: Match.objectLike({ DEFAULT_MODEL_AGENT: 'qwen3-235b', DEFAULT_MODEL_HINTS: 'kimi-k2-5' }) },
    });
    const policies = JSON.stringify(prod.findResources('AWS::IAM::Policy'));
    for (const name of [':bedrock:ap-northeast-1::foundation-model/qwen.qwen3-235b-a22b-2507-v1:0', ':bedrock:ap-northeast-1::foundation-model/moonshotai.kimi-k2.5']) {
      expect(policies).toContain(name);
    }
  });

  it('puts WAF and Play Integrity in production only (R-9, AR-4)', () => {
    prod.resourceCountIs('AWS::WAFv2::WebACLAssociation', 1);
    dev.resourceCountIs('AWS::WAFv2::WebACLAssociation', 0);
    dev.resourceCountIs('AWS::WAFv2::WebACL', 0);
    const devEnv = JSON.stringify(dev.findResources('AWS::Lambda::Function'));
    expect(devEnv).not.toContain('INTEGRITY_SECRET_ID');
  });

  it('makes the one web ACL of production, limiting the relay, the studio and the rest apart (ARCH-001 A-28)', () => {
    prod.resourceCountIs('AWS::WAFv2::WebACL', 1);
    const acl = JSON.stringify(prod.findResources('AWS::WAFv2::WebACL'));
    for (const rule of ['RateLimitRelay', 'RateLimitStudio', 'RateLimitOther', 'AmazonIpReputation']) expect(acl).toContain(rule);
    expect(acl).toContain('"SearchString":"relay.yorisoi-guide.com"');
    expect(acl).toContain('"SearchString":"local.yorisoi-guide.com"');
    prod.hasResourceProperties('AWS::SSM::Parameter', { Name: '/yorisoi-ai-relay/prod/waf-acl-arn' });
    // WAF refuses a description with other characters, and the deployment fails.
    const [description] = Object.values(prod.findResources('AWS::WAFv2::WebACL')).map((r) => r.Properties.Description as string);
    expect(description).toMatch(/^[\w+=:#@/\-,.\s]+$/);
  });

  it('starts production with a 30 USD budget and alarms to alerts@ (ARCH-001 A-27)', () => {
    prod.hasResourceProperties('AWS::SSM::Parameter', { Name: '/yorisoi-ai-relay/prod/monthly-budget-usd', Value: '30' });
    prod.hasResourceProperties('AWS::SNS::Subscription', { Protocol: 'email', Endpoint: 'alerts@yorisoi-guide.com' });
  });

  it('tells the operator about the budget and bad settings', () => {
    for (const name of ['SpendRatio', 'RelayPaused', 'InvalidSetting']) {
      prod.hasResourceProperties('AWS::CloudWatch::Alarm', { MetricName: name, Namespace: 'YorisoiAiRelay' });
    }
  });
});
