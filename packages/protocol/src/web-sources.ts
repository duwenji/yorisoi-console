import exclusion from './web-exclusion.schema.json' with { type: 'json' };
import sources from './web-sources.schema.json' with { type: 'json' };

/**
 * The files the operator delivers to the apps' preparer (platform ADR-AGENT A-26, console DES-015): copies of
 * platform's docs/contracts/api/web-sources.schema.json and web-exclusion.schema.json, which CI compares with
 * the platform's own. The console checks each file against them before putting it (DES-015 W-14).
 */
export const WEB_SOURCES_SCHEMA: Record<string, unknown> = sources;
export const WEB_EXCLUSION_SCHEMA: Record<string, unknown> = exclusion;

export const SCENES = ['calendar', 'season', 'livelihood', 'events', 'spot'] as const;
export const SOURCE_KINDS = ['national', 'prefecture', 'municipality', 'tourism', 'association'] as const;
export const EXCLUSION_KINDS = [
  'aggregator', 'ugc', 'misinformation', 'adult-gambling-illegal', 'incident-gossip', 'ai-generated', 'repeated-errors', 'unsuitable-page', 'opt-out',
] as const;
