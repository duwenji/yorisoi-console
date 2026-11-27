/** A package's text: written once, or per language (platform API-CHANNEL-PACKAGE, REQ-LANGUAGES F-17). */
export type LangText = string | Record<string, string>;
/** [value] in [lang], else in its first language; '' when missing. */
export declare function inLang(value: unknown, lang: string): string;
/** [value]'s languages other than [lang], in the package's order; empty when written once. */
export declare function otherLangs(value: unknown, lang: string): [string, string][];
