import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { tilesConfigs } from '../lib/tiles-config.js';
import { TilesStack } from '../lib/tiles-stack.js';

function template(name: 'dev' | 'prod') {
  // Skip building the image; tests look at the resources.
  const app = new App({ context: { 'aws:cdk:bundling-stacks': [] } });
  const stack = new TilesStack(app, `Tiles-${name}`, { config: tilesConfigs[name], env: { region: 'ap-northeast-1', account: '123456789012' } });
  return Template.fromStack(stack);
}

describe('TilesStack', () => {
  const prod = template('prod');
  const dev = template('dev');

  it('serves a private bucket through CloudFront, without access logs (API-SPOT-TILES S-7, S-12)', () => {
    prod.hasResourceProperties('AWS::S3::Bucket', {
      PublicAccessBlockConfiguration: { BlockPublicAcls: true, BlockPublicPolicy: true, IgnorePublicAcls: true, RestrictPublicBuckets: true },
    });
    prod.hasResourceProperties('AWS::CloudFront::Distribution', {
      DistributionConfig: Match.objectLike({
        DefaultRootObject: 'LICENSE.txt',
        Logging: Match.absent(),
        DefaultCacheBehavior: Match.objectLike({ ViewerProtocolPolicy: 'https-only', AllowedMethods: ['GET', 'HEAD'] }),
      }),
    });
  });

  it('lets CloudFront list the bucket, so a tile outside the range is 404 (API-SPOT-TILES)', () => {
    const policy = JSON.stringify(prod.findResources('AWS::S3::BucketPolicy'));
    expect(policy).toContain('s3:ListBucket');
    expect(policy).toContain('cloudfront.amazonaws.com');
  });

  it('runs on its schedules in production only; development is run by hand (ARCH-001)', () => {
    const states = (t: Template) => Object.values(t.findResources('AWS::Scheduler::Schedule')).map((r) => (r as { Properties: { State?: string } }).Properties.State);
    expect(states(prod)).toEqual(['ENABLED', 'ENABLED', 'ENABLED']);
    expect(states(dev)).toEqual(['DISABLED', 'DISABLED', 'DISABLED']);
  });

  it("reads only Tokyo's and Kanagawa's prefectures, on a smaller task, in development", () => {
    const defs = (t: Template) => JSON.stringify(t.findResources('AWS::ECS::TaskDefinition'));
    expect(defs(dev)).toContain('{"Name":"PREFECTURES","Value":"13 14"}');
    expect(defs(prod)).not.toContain('PREFECTURES');
    dev.hasResourceProperties('AWS::ECS::TaskDefinition', { Cpu: '1024', Memory: '4096' });
    prod.hasResourceProperties('AWS::ECS::TaskDefinition', { Cpu: '4096', Memory: '16384' });
  });

  it("makes Japan's tiles in production and Kanto's only in development", () => {
    const extract = (t: Template) => JSON.stringify(t.findResources('AWS::ECS::TaskDefinition'));
    expect(extract(prod)).toContain('{"Name":"EXTRACT","Value":"asia/japan"}');
    expect(extract(dev)).toContain('{"Name":"EXTRACT","Value":"asia/japan/kanto"}');
  });

  it('runs the batch every Wednesday at 3:00 in Japan, on Fargate (S-5, S-6)', () => {
    prod.hasResourceProperties('AWS::Scheduler::Schedule', {
      ScheduleExpression: 'cron(0 3 ? * WED *)',
      ScheduleExpressionTimezone: 'Asia/Tokyo',
      Target: Match.objectLike({ EcsParameters: Match.objectLike({ LaunchType: 'FARGATE' }) }),
    });
    prod.hasResourceProperties('AWS::ECS::TaskDefinition', { Cpu: '4096', Memory: '16384', EphemeralStorage: { SizeInGiB: 40 } });
  });

  it("makes the ledger's candidates once a year, and may call only its ranking model (AGENT A-22)", () => {
    prod.hasResourceProperties('AWS::Scheduler::Schedule', { ScheduleExpression: 'cron(0 4 1 4 ? *)', ScheduleExpressionTimezone: 'Asia/Tokyo' });
    prod.hasResourceProperties('AWS::ECS::TaskDefinition', {
      ContainerDefinitions: [Match.objectLike({ Command: ['python', '/app/ledger_candidates.py'] })],
    });
    const policies = JSON.stringify(prod.findResources('AWS::IAM::Policy'));
    expect(policies).toContain('foundation-model/qwen.qwen3-235b-a22b-2507-v1:0');
  });

  it('may invalidate its own distribution only', () => {
    const policies = JSON.stringify(prod.findResources('AWS::IAM::Policy'));
    expect(policies).toContain('cloudfront:CreateInvalidation');
    expect(policies).not.toMatch(/"cloudfront:CreateInvalidation","Resource":"\*"/);
  });

  it("reads JMA's feed every hour for the season's observations, and tells the operator when it keeps failing (AGENT A-27)", () => {
    prod.hasResourceProperties('AWS::Lambda::Function', { Handler: 'season_obs.handler', Runtime: 'python3.12' });
    prod.hasResourceProperties('AWS::Scheduler::Schedule', { ScheduleExpression: 'cron(17 * * * ? *)', ScheduleExpressionTimezone: 'Asia/Tokyo' });
    prod.hasResourceProperties('AWS::CloudWatch::Alarm', { EvaluationPeriods: 3, Threshold: 1 });
  });

  it('looks for a spot’s article by place with the batch’s Python, writing only the refs layer and its record (REQ-SPOT-REFERENCES F-30〜F-37)', () => {
    for (const t of [dev, prod]) {
      t.hasResourceProperties('AWS::Lambda::Function', { Handler: 'on_request.handler', Runtime: 'python3.12', Timeout: 25 });
      t.hasResourceProperties('AWS::SSM::Parameter', { Name: Match.stringLikeRegexp('/yorisoi-spot-tiles/.*/refs-function') });
      const statements = Object.entries(t.findResources('AWS::IAM::Policy'))
        .filter(([k]) => k.startsWith('RefsOnRequest'))
        .flatMap(([, p]) => p.Properties.PolicyDocument.Statement as { Action: string | string[]; Resource: unknown }[]);
      const writes = JSON.stringify(statements.filter((s) => [s.Action].flat().some((a) => a.startsWith('s3:Put') || a.startsWith('s3:Delete'))));
      expect(writes).toContain('v1/refs/*');
      expect(writes).toContain('_state/refs-on-request/*');
      expect(writes).not.toContain('v1/base/*');
    }
  });

  it('tells the operator when the batch fails', () => {
    prod.hasResourceProperties('AWS::Events::Rule', {
      EventPattern: Match.objectLike({ source: ['aws.ecs'], detail: Match.objectLike({ lastStatus: ['STOPPED'] }) }),
    });
    dev.hasResourceProperties('AWS::SNS::Subscription', { Protocol: 'email' });
  });

  it('keeps production tiles, and deletes development ones with the stack', () => {
    prod.hasResource('AWS::S3::Bucket', { DeletionPolicy: 'Retain' });
    dev.hasResource('AWS::S3::Bucket', { DeletionPolicy: 'Delete' });
  });

  it('pays for no NAT gateway', () => {
    expect(Object.keys(prod.findResources('AWS::EC2::NatGateway'))).toHaveLength(0);
  });
});
