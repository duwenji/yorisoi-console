import { App, Tags } from 'aws-cdk-lib';
import { AccountGuardStack, HOME_REGION } from '../lib/account-guard-stack.js';

// One per account, in Tokyo and in us-east-1 (platform ADR-PRODUCTION P-15):
// npx cdk -a "npx tsx bin/account-guard.ts" deploy --all -c alertEmail=alerts@yorisoi-guide.com
const app = new App();
const alertEmail = app.node.tryGetContext('alertEmail') as string | undefined;
if (!alertEmail) throw new Error('pass -c alertEmail=<address>: where the account notices go (docs/operations/deploy.md)');

for (const [id, region] of [['Home', HOME_REGION], ['UsEast1', 'us-east-1']] as const) {
  const stack = new AccountGuardStack(app, `YorisoiAccountGuard-${id}`, {
    stackName: 'YorisoiAccountGuard',
    alertEmail,
    env: { region },
    description: 'What watches the whole account: trail, budgets, and notices (platform ADR-PRODUCTION P-15)',
    terminationProtection: true,
  });
  Tags.of(stack).add('project', 'yorisoi-account');
}
