/**
 * The AI's replies that hold lines the apps say later (platform REQ-NEARBY-TALK D-22・F-36・D-23・F-38), cut as the
 * apps' `KeptLines` cut them, so a reviewer reads each line as the rider or walker will hear it:
 * a narration then its lines after 「続き：」, or chats made several at a time after their numbers.
 */
export type KeptPart = { label: string; text: string };

const NUMBER = /^[ 　]*[0-9０-９]{1,2}[ 　]*[：:．.、)）][ 　]*/;
const MORE = /^[ 　]*[【[（(]?続き[】\]）)]?[ 　]*[：:]?[ 　]*/;

const isMore = (line: string) => /^[【[（(]?続き/.test(line.trim());

/**
 * [output] cut into what is said, each with what it is; a reply with neither mark is one part, or one
 * chat a line when it has as many lines as the [chats] asked for (as the apps' `KeptLines`).
 */
export function keptParts(output: string, chats = 0): KeptPart[] {
  const lines = output.trim().split(/\r?\n/);
  const first = lines.findIndex(isMore);
  if (first >= 0) {
    const parts: KeptPart[] = [{ label: '本文', text: lines.slice(0, first).join('\n').trim() }];
    let n = 0;
    for (const line of lines.slice(first).map((l) => l.trim()).filter(Boolean)) {
      if (isMore(line)) parts.push({ label: `続き ${++n}（少しあとで話す）`, text: line.replace(MORE, '') });
      else parts[parts.length - 1]!.text += line;
    }
    return parts;
  }
  const numbered: KeptPart[] = [];
  for (const line of lines.map((l) => l.trim()).filter(Boolean)) {
    if (NUMBER.test(line)) numbered.push({ label: `雑談 ${numbered.length + 1}（間をあけて 1 つずつ話す）`, text: line.replace(NUMBER, '') });
    else if (numbered.length) numbered[numbered.length - 1]!.text += line;
  }
  if (numbered.length) return numbered;
  const plain = lines.map((l) => l.trim()).filter(Boolean);
  if (chats > 1 && plain.length === chats) return plain.map((text, i) => ({ label: `雑談 ${i + 1}（間をあけて 1 つずつ話す）`, text }));
  return [{ label: '', text: output.trim() }];
}
