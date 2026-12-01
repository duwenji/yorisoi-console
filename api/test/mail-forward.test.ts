import { describe, expect, it } from 'vitest';
import { rewrite } from '../src/mail/forward.js';

const own = 'contact@yorisoi-guide.com';

describe('rewrite: platform ADR-PRODUCTION P-14', () => {
  const raw = [
    'Return-Path: <bounce@example.org>',
    'DKIM-Signature: v=1; a=rsa-sha256; d=example.org;',
    '\tb=abc',
    'From: "Hanako Yamada" <hanako@example.org>',
    'To: contact@yorisoi-guide.com',
    'Subject: =?UTF-8?B?5qip5Yip44Gu55Sz44GX56uL44Gm?=',
    'Message-ID: <1@example.org>',
    'Content-Type: text/plain; charset=UTF-8',
    '',
    'body line 1',
    '',
    'body line 3',
  ].join('\r\n');

  it('sends from our own address, replies going to the writer', () => {
    const out = rewrite(raw, own);
    expect(out).toMatch(/^From: contact via Yorisoi <contact@yorisoi-guide\.com>\r\n/);
    expect(out).toContain('\r\nReply-To: "Hanako Yamada" <hanako@example.org>\r\n');
    expect(out).toContain('\r\nX-Original-From: "Hanako Yamada" <hanako@example.org>\r\n');
  });

  it('drops what belonged to the original sending, folded lines included', () => {
    const out = rewrite(raw, own);
    for (const gone of ['Return-Path', 'DKIM-Signature', 'b=abc', 'Message-ID']) expect(out).not.toContain(gone);
    expect(out).not.toMatch(/^From: "Hanako/m);
    expect(out).toContain('Subject: =?UTF-8?B?5qip5Yip44Gu55Sz44GX56uL44Gm?=');
  });

  it('keeps the body as it was, blank lines included', () => {
    expect(rewrite(raw, own).endsWith('\r\n\r\nbody line 1\r\n\r\nbody line 3')).toBe(true);
  });

  it('keeps an existing Reply-To rather than the From', () => {
    const out = rewrite('From: a@example.org\nReply-To: b@example.org\nSubject: x\n\nhi', own);
    expect(out).toContain('\nReply-To: b@example.org\n');
    expect(out.match(/Reply-To/g)).toHaveLength(1);
    expect(out.endsWith('\n\nhi')).toBe(true);
  });

  it('passes 8-bit bytes through unchanged', () => {
    const body = Buffer.from('こんにちは', 'utf8').toString('latin1');
    const out = rewrite(`From: a@example.org\r\n\r\n${body}`, own);
    expect(Buffer.from(out, 'latin1').toString('utf8').endsWith('こんにちは')).toBe(true);
  });
});
