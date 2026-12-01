import * as apigw from 'aws-cdk-lib/aws-apigateway';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as route53 from 'aws-cdk-lib/aws-route53';
import * as targets from 'aws-cdk-lib/aws-route53-targets';
import type { Construct } from 'constructs';

/**
 * The production domain (platform ADR-PRODUCTION P-3): registered in Route 53 in this account, and the
 * name every URL built into the apps uses, so rebuilding a stack never changes them. Development has none.
 * The wildcard certificates come from YorisoiCerts-prod (bin/certs.ts): CloudFront takes its own from
 * us-east-1, API Gateway's regional endpoints from Tokyo. Renewal keeps the ARNs.
 */
export const PROD_DOMAIN = {
  zoneName: 'yorisoi-guide.com',
  hostedZoneId: 'Z01803203S4A8MEFDZ9TJ',
  cloudFrontCertificateArn: 'arn:aws:acm:us-east-1:140023390410:certificate/2143e028-3800-4463-9968-1f77eed0cb90',
  regionalCertificateArn: 'arn:aws:acm:ap-northeast-1:140023390410:certificate/1cca6874-0d69-45e0-be0b-3bf1edce608b',
} as const;

export function hostedZone(scope: Construct): route53.IHostedZone {
  return route53.HostedZone.fromHostedZoneAttributes(scope, 'Zone', { hostedZoneId: PROD_DOMAIN.hostedZoneId, zoneName: PROD_DOMAIN.zoneName });
}

/** What a Distribution needs to answer at `name` with TLS 1.2 or later (P-3, AC-2); nothing without a name. */
export function cloudFrontDomain(scope: Construct, id: string, name: string | undefined): Partial<cloudfront.DistributionProps> {
  if (!name) return {};
  return {
    domainNames: [name],
    certificate: acm.Certificate.fromCertificateArn(scope, `${id}Certificate`, PROD_DOMAIN.cloudFrontCertificateArn),
    minimumProtocolVersion: cloudfront.SecurityPolicyProtocol.TLS_V1_2_2021,
  };
}

/** The Route 53 alias from `name` to the distribution. */
export function aliasToCloudFront(scope: Construct, id: string, name: string | undefined, distribution: cloudfront.IDistribution): void {
  if (!name) return;
  const zone = route53.HostedZone.fromHostedZoneAttributes(scope, `${id}Zone`, { hostedZoneId: PROD_DOMAIN.hostedZoneId, zoneName: PROD_DOMAIN.zoneName });
  const target = route53.RecordTarget.fromAlias(new targets.CloudFrontTarget(distribution));
  new route53.ARecord(scope, `${id}Alias`, { zone, recordName: name, target });
  new route53.AaaaRecord(scope, `${id}AliasV6`, { zone, recordName: name, target });
}

/** `name` for a REST API, its stage at the root: https://<name>/v1/… (TLS 1.2). */
export function restApiDomain(scope: Construct, id: string, name: string | undefined, api: apigw.RestApi): void {
  if (!name) return;
  const domain = new apigw.DomainName(scope, `${id}Domain`, {
    domainName: name,
    certificate: acm.Certificate.fromCertificateArn(scope, `${id}Certificate`, PROD_DOMAIN.regionalCertificateArn),
    endpointType: apigw.EndpointType.REGIONAL,
    securityPolicy: apigw.SecurityPolicy.TLS_1_2,
  });
  domain.addBasePathMapping(api, { stage: api.deploymentStage });
  const zone = route53.HostedZone.fromHostedZoneAttributes(scope, `${id}Zone`, { hostedZoneId: PROD_DOMAIN.hostedZoneId, zoneName: PROD_DOMAIN.zoneName });
  new route53.ARecord(scope, `${id}Alias`, { zone, recordName: name, target: route53.RecordTarget.fromAlias(new targets.ApiGatewayDomain(domain)) });
}
