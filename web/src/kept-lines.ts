/**
 * The AI's replies that hold lines the apps say later (platform REQ-NEARBY-TALK D-22・F-36・D-23・F-38), cut as the
 * apps' `KeptLines` cut them, so a reviewer reads each line as the rider or walker will hear it:
 * a narration then its lines after 「続き：」, or chats made several at a time after their numbers.
 */
export type KeptPart = { label: string; text: string };

const NUMBER = /^[ 　]*[0-9０-９]{1,2}[ 　]*[：:．.、)）][ 　]*/;
const MORE = /^[ 　]*[【[（(]?続き[】\]）)]?[ 　]*[：:]?[ 　]*/;

const isMore = (line: string) => /^[【[（(]?続き/.test(line.trim());

/** [output] cut into what is said, each with what it is; a reply with neither mark is one part. */
export function keptParts(output: string): KeptPart[] {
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
  return numbered.length ? numbered : [{ label: '', text: output.trim() }];
}
