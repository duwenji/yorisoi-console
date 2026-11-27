import { afterEach, describe, expect, it, vi } from 'vitest';
import { AI_SERVICES, listModels, preReview, reply } from '../src/ai';
import { inLang, otherLangs } from '../src/lang';

const [openai, deepseek] = AI_SERVICES as [(typeof AI_SERVICES)[0], (typeof AI_SERVICES)[0]];

function respond(body: unknown, status = 200) {
  const fetch = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify(body), { status }));
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

afterEach(() => vi.unstubAllGlobals());

describe('the review samples’ AI services', () => {
  it('sends each service its own endpoint, key and length parameter', async () => {
    for (const [service, url, param] of [
      [openai, 'https://api.openai.com/v1/chat/completions', 'max_completion_tokens'],
      [deepseek, 'https://api.deepseek.com/chat/completions', 'max_tokens'],
    ] as const) {
      const fetch = respond({ choices: [{ message: { content: ' こんにちは。 ' } }] });
      expect(await reply(service, 'sk-test', 'model-x', 'system prompt', 'user prompt')).toBe('こんにちは。');
      const [called, init] = fetch.mock.calls[0]!;
      expect(called).toBe(url);
      expect((init!.headers as Record<string, string>).Authorization).toBe('Bearer sk-test');
      const body = JSON.parse(String(init!.body));
      expect(body).toMatchObject({ model: 'model-x', messages: [{ role: 'system', content: 'system prompt' }, { role: 'user', content: 'user prompt' }] });
      expect(body[param]).toBe(2000);
      // DeepSeek's models think by default; the samples answer as the apps' AI does, without.
      expect(body.thinking).toEqual(service === deepseek ? { type: 'disabled' } : undefined);
    }
  });

  it('offers only chat models', async () => {
    respond({ data: [{ id: 'gpt-x', created: 2 }, { id: 'text-embedding-3', created: 3 }, { id: 'gpt-x-audio', created: 4 }, { id: 'gpt-old', created: 1 }] });
    expect(await listModels(openai, 'k')).toEqual(['gpt-x', 'gpt-old']);
    respond({ data: [{ id: 'deepseek-flash' }, { id: 'deepseek-v4-pro' }] });
    expect(await listModels(deepseek, 'k')).toEqual(['deepseek-flash', 'deepseek-v4-pro']);
  });

  it('says which service refused, and why', async () => {
    respond({ error: { message: 'Incorrect API key provided' } }, 401);
    await expect(reply(deepseek, 'bad', 'm', 's', 'u')).rejects.toThrow('DeepSeek: 401 Incorrect API key provided');
  });
});

describe('the first review', () => {
  const files = [{ name: 'collection.json', text: '{}' }];

  function replies(...bodies: unknown[]) {
    const fetch = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify(bodies.shift()), { status: 200 }));
    vi.stubGlobal('fetch', fetch);
    return fetch;
  }

  it('asks once more without JSON mode when the reply is empty or blanks', async () => {
    const fetch = replies(
      // DeepSeek's JSON mode on 2026-11-27: blanks up to the limit.
      { choices: [{ message: { content: '\n\n   \n' }, finish_reason: 'length' }] },
      { choices: [{ message: { content: '確かめました。\n{"concerns":[{"item":"2.8","quote":"q","reason":"r"}]}\n以上です。' }, finish_reason: 'stop' }] },
    );
    expect(await preReview(deepseek, 'k', 'deepseek-flash', 'collection', files)).toEqual([{ item: '2.8', quote: 'q', reason: 'r' }]);
    expect(fetch).toHaveBeenCalledTimes(2);
    const [first, second] = fetch.mock.calls.map((c) => JSON.parse(String(c[1]!.body)));
    expect(first).toMatchObject({ max_tokens: 8000, response_format: { type: 'json_object' }, thinking: { type: 'disabled' } });
    expect(second.response_format).toBeUndefined();
  });

  it('says why when both replies are empty', async () => {
    replies({ choices: [{ message: { content: null }, finish_reason: 'length' }] }, { choices: [{ message: { content: '' }, finish_reason: 'length' }] });
    await expect(preReview(deepseek, 'k', 'deepseek-v4-pro', 'collection', files)).rejects.toThrow('DeepSeek: 返事が空でした（2 回）。終わった理由: length');
  });

  it('reads a reply wrapped in a json block', async () => {
    replies({ choices: [{ message: { content: '```json\n{"concerns":[]}\n```' } }] });
    expect(await preReview(openai, 'k', 'gpt-x', 'collection', files)).toEqual([]);
  });
});

describe('texts per language', () => {
  it('shows the package language, else the first, and lists the others', () => {
    const name = { ja: '浅草界隈ガイド', en: 'Asakusa Area Guide', ko: '아사쿠사' };
    expect(inLang(name, 'ja')).toBe('浅草界隈ガイド');
    expect(inLang(name, 'fr')).toBe('浅草界隈ガイド');
    expect(inLang('一度だけ', 'ja')).toBe('一度だけ');
    expect(inLang(undefined, 'ja')).toBe('');
    expect(otherLangs(name, 'ja')).toEqual([['en', 'Asakusa Area Guide'], ['ko', '아사쿠사']]);
    expect(otherLangs('一度だけ', 'ja')).toEqual([]);
  });
});
