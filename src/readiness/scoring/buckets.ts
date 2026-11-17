import type {
  BucketSummary,
  CheckBucket,
  EmergingSignal,
  Impact,
  ReadinessCheck,
  ReportBuckets,
} from '../report.js';

/** The maximum number of points from emerging signals. */
export const EMERGING_CAP = 5;

/** The points of the core bucket. A test checks that the core weights sum to this value. */
export const CORE_POINTS = 75;
/** The points of the extended bucket. */
export const EXTENDED_POINTS = 25;

/** The meaning of each impact level. The level comes from the scoring weight of the check. */
export const IMPACT_LEVELS: Readonly<Record<Impact, string>> = {
  high: 'Agents are typically blocked or badly degraded. Fix these before anything else.',
  medium: 'Agents get through, but with friction that costs you answers, traffic or conversions.',
  low: 'Worth doing. An agent can already use the site without it.',
};

/** The impact level of a check, from its weight and its bucket. */
export function checkImpact(weight: number, bucket: CheckBucket): Impact {
  if (bucket === 'core') return weight >= 7 ? 'high' : 'medium';
  return weight >= 3 ? 'medium' : 'low';
}

function creditFor(check: ReadinessCheck): number {
  if (check.status === 'pass') return check.weight;
  if (check.status === 'partial') return check.weight / 2;
  return 0;
}

/** A check that did not apply. An unmeasured check is also `na`, but its score counts as zero. */
export function isInapplicable(check: ReadinessCheck): boolean {
  return check.status === 'na' && check.unmeasured !== true;
}

/** Score one bucket. An unmeasured check counts as zero, so a partial scan never scores higher. */
function summariseBucket(
  checks: readonly ReadinessCheck[],
  bucket: CheckBucket,
  points: number,
): BucketSummary {
  const inBucket = checks.filter((check) => check.bucket === bucket);
  const counted = inBucket.filter((check) => !isInapplicable(check));
  const { weight: available, earned, unmeasured } = tally(counted);

  return {
    earned: available === 0 ? 0 : roundToTenth((earned / available) * points),
    available: points,
    passing: counted.filter((check) => check.status === 'pass').length,
    total: counted.length - unmeasured,
    ...(unmeasured === 0 ? {} : { unmeasured }),
    notApplicable: inBucket.filter((check) => isInapplicable(check)).length,
  };
}

/** The summary of each bucket of a report. */
export function scoreBuckets(
  checks: readonly ReadinessCheck[],
  emerging: readonly EmergingSignal[],
): ReportBuckets {
  return {
    core: summariseBucket(checks, 'core', CORE_POINTS),
    extended: summariseBucket(checks, 'extended', EXTENDED_POINTS),
    emerging: {
      points: Math.min(EMERGING_CAP, emerging.length),
      max: EMERGING_CAP,
      signals: emerging,
    },
  };
}

export interface Tally {
  readonly weight: number;
  readonly earned: number;
  readonly unmeasured: number;
}

export function tally(counted: readonly ReadinessCheck[]): Tally {
  return {
    weight: counted.reduce((total, check) => total + check.weight, 0),
    earned: counted.reduce((total, check) => total + creditFor(check), 0),
    unmeasured: counted.filter((check) => check.unmeasured === true).length,
  };
}

export function roundToTenth(value: number): number {
  return Math.round(value * 10) / 10;
}
