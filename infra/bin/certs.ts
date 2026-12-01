import { App, CfnOutput, Stack, Tags } from 'aws-cdk-lib';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import { PROD_DOMAIN, hostedZone } from '../lib/domain.js';

// The production wildcard certificates (platform ADR-PRODUCTION P-3): us-east-1 for CloudFront,
// Tokyo for API Gateway. Deploy once, then copy the two ARNs into PROD_DOMAIN (lib/domain.ts).
// npx cdk -a "npx tsx bin/certs.ts" deploy --all
const app = new App();
for (const [id, region] of [['UsEast1', 'us-east-1'], ['Tokyo', 'ap-northeast-1']] as const) {
  const stack = new Stack(app, `YorisoiCerts-prod-${id}`, {
    stackName: 'YorisoiCerts-prod',
    env: { region },
    description: `The production wildcard certificate in ${region} (platform ADR-PRODUCTION P-3)`,
    terminationProtection: true,
  });
  const certificate = new acm.Certificate(stack, 'Wildcard', {
    domainName: `*.${PROD_DOMAIN.zoneName}`,
    validation: acm.CertificateValidation.fromDns(hostedZone(stack)),
  });
  new CfnOutput(stack, 'CertificateArn', { value: certificate.certificateArn });
  Tags.of(stack).add('project', 'yorisoi-certs');
  Tags.of(stack).add('environment', 'prod');
}
