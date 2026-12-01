/**
 * Rewrites a received message so it can be sent on from our own address (platform ADR-PRODUCTION P-14).
 * The sender's domain would fail SPF and DMARC if we sent as them, so the message goes out From the
 * address it came to, with Reply-To the original sender. The raw text is handled as latin1 so 8-bit
 * bodies pass through byte for byte.
 */

/** Headers that belong to the original sending and would be wrong, or break signing, when we send it on. */
const DROP = new Set(['from', 'return-path', 'sender', 'message-id', 'dkim-signature', 'reply-to']);

interface Header {
  name: string;
  /** The whole header, folded lines and all, without the final line break. */
  text: string;
}

function split(raw: string): { headers: Header[]; eol: string; body: string } {
  const crlf = raw.indexOf('\r\n\r\n');
  const lf = raw.indexOf('\n\n');
  const useCrlf = crlf >= 0 && (lf < 0 || crlf <= lf);
  const eol = useCrlf ? '\r\n' : '\n';
  const at = useCrlf ? crlf : lf;
  const head = at >= 0 ? raw.slice(0, at) : raw;
  const body = at >= 0 ? raw.slice(at + eol.length * 2) : '';
  const headers: Header[] = [];
  for (const line of head.split(eol)) {
    if (/^[ \t]/.test(line) && headers.length > 0) {
      headers[headers.length - 1]!.text += eol + line;
    } else if (line.length > 0) {
      headers.push({ name: line.slice(0, Math.max(0, line.indexOf(':'))).trim().toLowerCase(), text: line });
    }
  }
  return { headers, eol, body };
}

function valueOf(header: Header): string {
  return header.text.slice(header.text.indexOf(':') + 1).trim();
}

/** The message to send on from `ownAddress`, replies going back to whoever wrote it. */
export function rewrite(raw: string, ownAddress: string): string {
  const { headers, eol, body } = split(raw);
  const from = headers.find((h) => h.name === 'from');
  const replyTo = headers.find((h) => h.name === 'reply-to');
  const local = ownAddress.split('@')[0]!;
  const kept = headers.filter((h) => !DROP.has(h.name)).map((h) => h.text);
  const added = [`From: ${local} via Yorisoi <${ownAddress}>`];
  const replyAddress = replyTo ? valueOf(replyTo) : from ? valueOf(from) : undefined;
  if (replyAddress) added.push(`Reply-To: ${replyAddress}`);
  if (from) added.push(`X-Original-From: ${valueOf(from)}`);
  return [...added, ...kept].join(eol) + eol + eol + body;
}
