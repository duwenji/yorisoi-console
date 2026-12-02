import * as ssm from 'aws-cdk-lib/aws-ssm';
import * as wafv2 from 'aws-cdk-lib/aws-wafv2';
import type { Construct } from 'constructs';

/**
 * Production has one web ACL in Tokyo (platform ADR-PRODUCTION P-13), made by the relay's stack, which is
 * deployed first (P-5), and attached by the studio and the console, which read its ARN from Parameter Store.
 * Each use keeps its own limit per source address: a rate rule scoped to the name the request was sent to.
 */
export const WAF_ACL_PARAMETER = (env: string) => `/yorisoi-ai-relay/${env}/waf-acl-arn`;

/** The limit per source address in 5 minutes (console ARCH-001 A-18・A-21・A-23). */
const LIMIT = 300;

export interface SharedWebAclProps {
  env: string;
  /** Each API's name and its rule (the relay's and the studio's). Anything else, the console's user pool included, shares one more rule. */
  hosts: { rule: string; host: string }[];
}

const hostIs = (host: string): wafv2.CfnWebACL.StatementProperty => ({
  byteMatchStatement: {
    fieldToMatch: { singleHeader: { Name: 'host' } },
    positionalConstraint: 'EXACTLY',
    searchString: host,
    textTransformations: [{ priority: 0, type: 'LOWERCASE' }],
  },
});

const visibility = (metricName: string) => ({ cloudWatchMetricsEnabled: true, metricName, sampledRequestsEnabled: false });

/** Makes the shared web ACL and puts its ARN in Parameter Store. */
export function sharedWebAcl(scope: Construct, props: SharedWebAclProps): wafv2.CfnWebACL {
  const { env, hosts } = props;
  if (hosts.length === 0) throw new Error('the shared web ACL needs the names of the APIs');
  // An OR statement needs two or more statements.
  const named = hosts.map((h) => hostIs(h.host));
  const others: wafv2.CfnWebACL.StatementProperty = { notStatement: { statement: named.length === 1 ? named[0]! : { orStatement: { statements: named } } } };
  const acl = new wafv2.CfnWebACL(scope, 'SharedWaf', {
    scope: 'REGIONAL',
    defaultAction: { allow: {} },
    description: `Yorisoi (${env}): the relay, the studio and the console's user pool (ADR-PRODUCTION P-13)`,
    visibilityConfig: visibility(`yorisoi-${env}`),
    rules: [
      ...hosts.map((h, i) => ({
        name: `RateLimit${h.rule}`,
        priority: i,
        action: { block: { customResponse: { responseCode: 429 } } },
        statement: { rateBasedStatement: { limit: LIMIT, evaluationWindowSec: 300, aggregateKeyType: 'IP', scopeDownStatement: hostIs(h.host) } },
        visibilityConfig: visibility(`RateLimit${h.rule}`),
      })),
      {
        // The user pool (Cognito's own names) and the APIs' AWS names.
        name: 'RateLimitOther',
        priority: hosts.length,
        action: { block: {} },
        statement: { rateBasedStatement: { limit: LIMIT, evaluationWindowSec: 300, aggregateKeyType: 'IP', scopeDownStatement: others } },
        visibilityConfig: visibility('RateLimitOther'),
      },
      {
        name: 'AmazonIpReputation',
        priority: hosts.length + 1,
        overrideAction: { none: {} },
        statement: { managedRuleGroupStatement: { vendorName: 'AWS', name: 'AWSManagedRulesAmazonIpReputationList' } },
        visibilityConfig: visibility('AmazonIpReputation'),
      },
    ],
  });
  new ssm.StringParameter(scope, 'SharedWafParameter', {
    parameterName: WAF_ACL_PARAMETER(env),
    stringValue: acl.attrArn,
    description: 'The web ACL the studio and the console attach to (ADR-PRODUCTION P-13)',
  });
  return acl;
}

/** Attaches the shared web ACL, read from Parameter Store at deploy time, to `resourceArn`. */
export function attachSharedWebAcl(scope: Construct, id: string, env: string, resourceArn: string): void {
  new wafv2.CfnWebACLAssociation(scope, id, {
    resourceArn,
    webAclArn: ssm.StringParameter.valueForStringParameter(scope, WAF_ACL_PARAMETER(env)),
  });
}
