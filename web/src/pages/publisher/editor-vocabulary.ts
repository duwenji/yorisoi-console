import { KNOWN_APPS } from '@yorisoi-console/protocol/ecosystem';
import { VOCABULARY as BASE } from '@yorisoi-console/protocol/vocabulary';

/** The package's values (DES-014 R-10) with the apps' names, for the editor's choices. */
export const VOCABULARY = { ...BASE, apps: Object.fromEntries(Object.entries(KNOWN_APPS).map(([id, app]) => [id, app.name])) as Record<string, string> };

/** The activities the editor offers: `cycle` has no app, so only a draft that already has it shows it. */
export const activityOptions = (selected: readonly string[]): string[] =>
  VOCABULARY.activities.filter((a) => a !== 'cycle' || selected.includes(a));

/** Which features each app has, as a line under the editor's choice of features. */
export const KNOWN_APPS_FOR_SCREEN = Object.values(KNOWN_APPS).map((app) => `${app.name}（${app.features.join(' ')}）`).join('、');
