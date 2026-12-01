import { App, type Stack } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { configs } from '../lib/config.js';
import { ConsoleStack } from '../lib/console-stack.js';
import { PROD_DOMAIN } from '../lib/domain.js';
import { localMaterialsConfigs } from '../lib/local-materials-config.js';
import { LocalMaterialsStack } from '../lib/local-materials-stack.js';
import { relayConfigs } from '../lib/relay-config.js';
import { RelayStack } from '../lib/relay-stack.js';
import { tilesConfigs } from '../lib/tiles-config.js';
import { TilesStack } from '../lib/tiles-stack.js';

const webDist = mkdtempSync(join(tmpdir(), 'web-dist-'));
writeFileSync(join(webDist, 'index.html'), '<!doctype html>');
const validatorZip = join(webDist, 'validator.zip');
writeFileSync(validatorZip, 'zip');
const env = { region: 'ap-northeast-1', account: '123456789012' };

function templates(name: 'dev' | 'prod') {
  // One app per stack: an app is synthesized once.
  const of = (make: (app: App) => Stack) => Template.fromStack(make(new App({ context: { 'aws:cdk:bundling-stacks': [] } })));
  return {
    relay: of((app) => new RelayStack(app, `Relay-${name}`, { config: relayConfigs[name], env })),
    tiles: of((app) => new TilesStack(app, `Tiles-${name}`, { config: tilesConfigs[name], env })),
    studio: of((app) => new LocalMaterialsStack(app, `Studio-${name}`, { config: localMaterialsConfigs[name], env })),
    console: of((app) => new ConsoleStack(app, `Console-${name}`, { config: { ...configs[name], rootPublicKey: 'A'.repeat(43) }, webDist, validatorZip, env })),
  };
}

describe('the production domain (platform ADR-PRODUCTION P-3, AC-2)', () => {
  const prod = templates('prod');
  const dev = templates('dev');

  it('puts the two APIs at their own names, the stage at the root, TLS 1.2', () => {
    for (const [t, name] of [[prod.relay, 'relay.yorisoi-guide.com'], [prod.studio, 'local.yorisoi-guide.com']] as const) {
      t.hasResourceProperties('AWS::ApiGateway::DomainName', {
        DomainName: name,
        RegionalCertificateArn: PROD_DOMAIN.regionalCertificateArn,
        EndpointConfiguration: { Types: ['REGIONAL'] },
        SecurityPolicy: 'TLS_1_2',
      });
      t.hasResourceProperties('AWS::ApiGateway::BasePathMapping', { Stage: Match.anyValue() });
      t.hasResourceProperties('AWS::Route53::RecordSet', { Name: `${name}.`, Type: 'A', HostedZoneId: PROD_DOMAIN.hostedZoneId });
    }
  });

  it('puts the four distributions at their own names with the us-east-1 certificate, TLS 1.2 (2021)', () => {
    for (const [t, name] of [
      [prod.tiles, 'tiles.yorisoi-guide.com'],
      [prod.studio, 'audio.yorisoi-guide.com'],
      [prod.console, 'channels.yorisoi-guide.com'],
      [prod.console, 'console.yorisoi-guide.com'],
    ] as const) {
      t.hasResourceProperties('AWS::CloudFront::Distribution', {
        DistributionConfig: Match.objectLike({
          Aliases: [name],
          ViewerCertificate: { AcmCertificateArn: PROD_DOMAIN.cloudFrontCertificateArn, MinimumProtocolVersion: 'TLSv1.2_2021', SslSupportMethod: 'sni-only' },
        }),
      });
      for (const type of ['A', 'AAAA']) t.hasResourceProperties('AWS::Route53::RecordSet', { Name: `${name}.`, Type: type });
    }
  });

  it('builds the console’s and the studio’s own URLs from the names', () => {
    prod.console.hasResourceProperties('AWS::Cognito::UserPoolClient', { CallbackURLs: ['https://console.yorisoi-guide.com/callback'] });
    prod.studio.hasResourceProperties('AWS::Lambda::Function', { Environment: { Variables: Match.objectLike({ AUDIO_BASE_URL: 'https://audio.yorisoi-guide.com' }) } });
  });

  it('leaves development on the AWS names', () => {
    for (const t of Object.values(dev)) {
      t.resourceCountIs('AWS::ApiGateway::DomainName', 0);
      t.resourceCountIs('AWS::Route53::RecordSet', 0);
      expect(JSON.stringify(t.findResources('AWS::CloudFront::Distribution'))).not.toContain('Aliases');
    }
  });
});
