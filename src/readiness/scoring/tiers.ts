import { TIER_MINIMUM_SCORE } from '../limits.js';
import type { CheckId, CheckStatus, ReadinessCheck, Tier } from '../types.js';

/** One tier, with the lowest score that reaches it. */
export interface TierBand {
  readonly minimum: number;
  readonly id: Tier;
  readonly label: string;
}

const NOT_READY: TierBand = { minimum: 0, id: 'not-ready', label: 'Not agent-ready' };

/** Score to named tier, best first. Thresholds are Honeyguide's own calibration. */
export const TIERS: readonly TierBand[] = [
  { minimum: TIER_MINIMUM_SCORE['agent-ready'], id: 'agent-ready', label: 'Agent-ready' },
  { minimum: TIER_MINIMUM_SCORE.operable, id: 'operable', label: 'Operable with friction' },
  { minimum: TIER_MINIMUM_SCORE.struggling, id: 'struggling', label: 'Agents will struggle' },
  NOT_READY,
];

/** The band a score lands in. Always matches, because the last band starts at 0. */
export function tierForScore(score: number): TierBand {
  return TIERS.find((band) => score >= band.minimum) ?? NOT_READY;
}

/** Worst to best. The CLI gate compares tiers by this order, not by score. */
export const TIER_ORDER: readonly Tier[] = ['not-ready', 'struggling', 'operable', 'agent-ready'];

/** Position in `TIER_ORDER`; higher is better. -1 for an unknown tier. */
export function tierRank(tier: string): number {
  return TIER_ORDER.indexOf(tier as Tier);
}

/** The label of a tier for a report. */
export function labelForTier(tier: Tier): string {
  return TIERS.find((band) => band.id === tier)?.label ?? tier;
}

/** The readable floor: a site that an agent can reach and read is never below `operable`. */
export function applyTier(
  score: number,
  checks: readonly ReadinessCheck[],
): { tier: Tier; label: string; tierNote: string | null } {
  const band = tierForScore(score);
  if (band.id !== 'struggling' && band.id !== 'not-ready') {
    return { tier: band.id, label: band.label, tierNote: null };
  }

  const statusOf = (id: CheckId): CheckStatus | undefined =>
    checks.find((check) => check.id === id)?.status;
  const renderStatus = statusOf('server-rendered-content');
  // Each clause must be measured and must pass: `--no-ua-probes` makes `agent-ua-reachability`
  // `na`.
  const readable =
    statusOf('http-accessibility') === 'pass' &&
    statusOf('agent-ua-reachability') === 'pass' &&
    statusOf('redirect-hygiene') === 'pass' &&
    (renderStatus === 'pass' || renderStatus === 'partial');

  if (!readable) return { tier: band.id, label: band.label, tierNote: null };
  return {
    tier: 'operable',
    label: labelForTier('operable'),
    tierNote:
      'readable floor: the site is reachable and server-rendered, so agents can use it today: the score reflects missing agent surfaces, not broken access',
  };
}
