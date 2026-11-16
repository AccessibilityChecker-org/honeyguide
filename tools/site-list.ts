/**
 * The site list: 30 real sites, and the result that a scan of each site gave.
 * `scan-site-list.ts` scans the sites again and prints each result that changed.
 */
import type { HoneyguideErrorCode } from '../src/errors.js';
import { isHoneyguideError, TargetBlockedError } from '../src/errors.js';
import type { CheckStatus, ReadinessReport, Tier } from '../src/readiness/index.js';

export type SiteKind = 'content' | 'shop' | 'saas' | 'docs' | 'api' | 'bot-protection';

export interface Site {
  readonly name: string;
  readonly url: string;
  readonly kind: SiteKind;
}

/** The part of a scan that the site list compares. */
export type SiteResult =
  | {
      readonly score: number;
      readonly tier: Tier;
      readonly checks: Readonly<Record<string, CheckStatus>>;
    }
  | {
      /** The scan gave no report, for example because the site blocks the scanner. */
      readonly error: HoneyguideErrorCode;
      readonly access?: TargetBlockedError['access'];
    };

export type SiteResults = Readonly<Record<string, SiteResult>>;

const resultOfReport = (report: ReadinessReport): SiteResult => ({
  score: report.score,
  tier: report.tier,
  checks: Object.fromEntries(report.checks.map((check) => [check.id, check.status])),
});

/** The result of a scan that threw, or `null` for an error that is not a scan outcome. */
const resultOfError = (error: unknown): SiteResult | null => {
  if (!isHoneyguideError(error)) return null;
  if (error instanceof TargetBlockedError) return { error: error.code, access: error.access };
  return { error: error.code };
};

/** Run one scan, and give its result. An error that is a fault of the tool goes to the caller. */
export const resultOf = async (scan: () => Promise<ReadinessReport>): Promise<SiteResult> => {
  try {
    return resultOfReport(await scan());
  } catch (error) {
    const result = resultOfError(error);
    if (result === null) throw error;
    return result;
  }
};

const outcome = (result: SiteResult): string => {
  if ('score' in result) return `score ${result.score} (${result.tier})`;
  return result.access === undefined ? result.error : `${result.error} (${result.access})`;
};

/** One line for each part of `actual` that is not equal to `expected`. */
export const differences = (expected: SiteResult | undefined, actual: SiteResult): string[] => {
  if (expected === undefined) return [`no saved result; now ${outcome(actual)}`];
  const lines: string[] = [];
  if (outcome(expected) !== outcome(actual)) {
    lines.push(`${outcome(expected)} -> ${outcome(actual)}`);
  }
  if (!('score' in expected) || !('score' in actual)) return lines;
  const ids = new Set([...Object.keys(expected.checks), ...Object.keys(actual.checks)]);
  for (const id of ids) {
    const [before, after] = [expected.checks[id], actual.checks[id]];
    if (before !== after) lines.push(`${id}: ${before ?? 'no check'} -> ${after ?? 'no check'}`);
  }
  return lines;
};
