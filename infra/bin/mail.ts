import { App, Tags } from 'aws-cdk-lib';
import { MailStack, mailConfig } from '../lib/mail-stack.js';

// Production only: the domain's mail (ARCH-001 A-25).
// npx cdk -a "npx tsx bin/mail.ts" deploy
const app = new App();
const stack = new MailStack(app, 'YorisoiMail-prod', {
  config: mailConfig,
  env: { region: 'ap-northeast-1' },
  description: 'The domain’s mail: sending as the domain, and contact@ and alerts@ forwarded to Gmail (ARCH-001 A-25)',
  terminationProtection: true,
});
Tags.of(stack).add('project', 'yorisoi-mail');
Tags.of(stack).add('environment', 'prod');
