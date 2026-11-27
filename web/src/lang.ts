/** A package's text: written once, or per language (platform API-CHANNEL-PACKAGE, REQ-LANGUAGES F-17). */
export type LangText = string | Record<string, string>;

/** [value] in [lang], else in its first language; '' when missing. */
export function inLang(value: unknown, lang: string): string {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object') {
    const map = value as Record<string, unknown>;
    const v = map[lang] ?? Object.values(map)[0];
    return typeof v === 'string' ? v : '';
  }
  return '';
}

/** [value]'s languages other than [lang], in the package's order; empty when written once. */
export function otherLangs(value: unknown, lang: string): [string, string][] {
  if (!value || typeof value !== 'object') return [];
  return Object.entries(value as Record<string, unknown>).filter((e): e is [string, string] => e[0] !== lang && typeof e[1] === 'string');
}
