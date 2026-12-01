import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { SESv2Client, SendEmailCommand } from '@aws-sdk/client-sesv2';
import type { SESEvent } from 'aws-lambda';
import { rewrite } from './forward.js';

function env(name: string): string {
  return process.env[name] || (() => { throw new Error(`${name} is not set`); })();
}

const s3 = new S3Client({});
const ses = new SESv2Client({});
/** Our address → where it is read, e.g. {"contact@yorisoi-guide.com": "…@gmail.com"}. */
const forwards = JSON.parse(env('FORWARDS')) as Record<string, string>;

/** SES has stored the message in S3; send it on to the Gmail behind each of our addresses (platform ADR-PRODUCTION P-14). */
export async function handler(event: SESEvent): Promise<void> {
  for (const record of event.Records) {
    const { mail, receipt } = record.ses;
    if (receipt.spamVerdict.status === 'FAIL' || receipt.virusVerdict.status === 'FAIL') {
      console.log(JSON.stringify({ dropped: mail.messageId, spam: receipt.spamVerdict.status, virus: receipt.virusVerdict.status }));
      continue;
    }
    const object = await s3.send(new GetObjectCommand({ Bucket: env('BUCKET'), Key: `${env('PREFIX')}${mail.messageId}` }));
    const raw = Buffer.from(await object.Body!.transformToByteArray()).toString('latin1');
    for (const recipient of receipt.recipients) {
      const own = recipient.toLowerCase();
      const to = forwards[own];
      if (!to) continue;
      const out = await ses.send(new SendEmailCommand({
        FromEmailAddress: own,
        Destination: { ToAddresses: [to] },
        Content: { Raw: { Data: Buffer.from(rewrite(raw, own), 'latin1') } },
      }));
      // Who wrote and what about stay out of the log; the message is in S3 for 30 days.
      console.log(JSON.stringify({ forwarded: mail.messageId, to: own, sent: out.MessageId }));
    }
  }
}
