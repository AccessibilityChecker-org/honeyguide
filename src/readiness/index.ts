/**
 * Honeyguide Readiness: the site-level audit. It is a separate entry point because it makes
 * network requests, each through the URL policy and the scan budget in `src/net`.
 *
 * One score, 0-100: core (75 pts) is what every public site needs, extended (25 pts) is
 * agent-specific surfaces, and emerging (up to +5) is adoption of standards too new to require. A check in the
 * emerging bucket has weight 0: its result is in the report only.
 */

export type * from './types.js';
export { GUIDANCE } from './checks/registry.js';
export { EMERGING_CAP, EMERGING_SIGNALS } from './emerging.js';
export type { EmergingDefinition } from './emerging.js';
export { DEFAULT_USER_AGENT } from './options.js';
export { PROBE_USER_AGENTS } from './bots.js';
export { CHECKS } from './checks/registry.js';
export { SCORING_VERSION } from './scoring/version.js';
export {
  CORE_POINTS,
  EXTENDED_POINTS,
  IMPACT_LEVELS,
  checkImpact,
  scoreBuckets,
} from './scoring/buckets.js';
export { TIERS, TIER_ORDER, labelForTier, tierForScore, tierRank } from './scoring/tiers.js';
export type { TierBand } from './scoring/tiers.js';
export { AUDIENCES, PROFILES, audiencesFor } from './scoring/profiles.js';
export type { ReadinessOptions } from './options.js';
export { checkReadiness, normaliseSite, scanOrigin, scanPage, verifyCheck } from './api.js';
export type { OriginScan } from './api.js';
