import { describe, expect, it } from 'vitest';
import { keptParts } from '../src/kept-lines';

describe('keptParts', () => {
  it('cuts a narration from its more', () => {
    expect(keptParts('聖橋です。\n\nアーチが美しい橋です。\n続き：そういえばさっきの聖橋、\n夜もきれいです。\n【続き】川面も見てみて。')).toEqual([
      { label: '本文', text: '聖橋です。\n\nアーチが美しい橋です。' },
      { label: '続き 1（少しあとで話す）', text: 'そういえばさっきの聖橋、夜もきれいです。' },
      { label: '続き 2（少しあとで話す）', text: '川面も見てみて。' },
    ]);
  });

  it('cuts chats made together at their numbers', () => {
    expect(keptParts('1：秋の風だね。\n２．もうすぐ夕方。\n3) けっこう走ったね。').map((p) => p.text)).toEqual(['秋の風だね。', 'もうすぐ夕方。', 'けっこう走ったね。']);
  });

  it('cuts chats made together at their lines when the AI left the numbers out', () => {
    expect(keptParts('秋の風だね。\nもうすぐ夕方。\nけっこう走ったね。', 3).map((p) => p.text)).toEqual(['秋の風だね。', 'もうすぐ夕方。', 'けっこう走ったね。']);
    expect(keptParts('秋の風だね。\nもうすぐ夕方。', 3)).toHaveLength(1);
  });

  it('leaves a reply without marks as it is', () => {
    expect(keptParts('秋の風が気持ちいいね。')).toEqual([{ label: '', text: '秋の風が気持ちいいね。' }]);
  });
});
