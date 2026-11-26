/**
 * The `--baseline` option: the report of an earlier scan, and what changed
 * since that scan.
 */

import { readFile } from 'node:fs/promises';

import { InvalidArgumentError, errorMessage } from '../errors.js';
import { SCORING_VERSION } from '../readiness/index.js';
import type { CheckStatus, ReadinessReport } from '../readiness/report.js';
import { isRecord } from '../validate.js';

const STATUSES: readonly string[] = ['pass', 'partial', 'fail', 'na'] satisfies CheckStatus[];
const MAX_SCORE = 100;

export interface Baseline {
  readonly score: number;
  readonly statuses: ReadonlyMap<string, CheckStatus>;
}

/** What the `--json` report has under `baseline`. */
export interface BaselineChange {
  /** The score of the baseline report. */
  readonly score: number;
  /** The score of this scan minus the score of the baseline report. */
  readonly scoreChange: number;
  /** Each check that has another status than in the baseline report. */
  readonly checks: readonly {
    readonly id: string;
    readonly from: CheckStatus;
    readonly to: CheckStatus;
  }[];
}

/**
 * Read the report that `--baseline` names.
 *
 * @throws {InvalidArgumentError} when the file is not a report, or when its
 *         scoring version is not the scoring version of this package. A score
 *         from other weights says nothing about a change on the site.
 */
export async function readBaseline(path: string): Promise<Baseline> {
  const report = parse(path, await readText(path));
  const score = report['score'];
  if (typeof score !== 'number' || !(score >= 0 && score <= MAX_SCORE)) {
    throw new InvalidArgumentError(
      `--baseline: ${path} is not a report. Make the file with honeyguide <site> --json.`,
    );
  }
  assertSameScoring(path, report['scoringVersion']);

  const checks: unknown = report['checks'];
  const statuses = new Map<string, CheckStatus>();
  for (const check of Array.isArray(checks) ? checks : []) {
    if (!isRecord(check)) continue;
    const { id, status } = check;
    if (typeof id === 'string' && typeof status === 'string' && STATUSES.includes(status)) {
      statuses.set(id, status as CheckStatus);
    }
  }
  return { score, statuses };
}

async function readText(path: string): Promise<string> {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    throw new InvalidArgumentError(`--baseline: cannot read ${path}: ${errorMessage(error)}`);
  }
}

function parse(path: string, text: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new InvalidArgumentError(`--baseline: ${path} is not a JSON file`);
  }
  return isRecord(value) ? value : {};
}

function assertSameScoring(path: string, version: unknown): void {
  if (version === SCORING_VERSION) return;
  const found =
    typeof version === 'number' ? `has scoring version ${version}` : 'has no scoring version';
  throw new InvalidArgumentError(
    `--baseline: ${path} ${found}, and this honeyguide has scoring version ${SCORING_VERSION}. ` +
      'The two scores do not compare. Make a new baseline report with this honeyguide.',
  );
}

export function compareWithBaseline(
  report: Pick<ReadinessReport, 'score' | 'checks'>,
  baseline: Baseline,
): BaselineChange {
  const checks = report.checks.flatMap((check) => {
    const from = baseline.statuses.get(check.id);
    return from === undefined || from === check.status
      ? []
      : [{ id: check.id, from, to: check.status }];
  });
  return {
    score: baseline.score,
    scoreChange: Math.round((report.score - baseline.score) * 10) / 10,
    checks,
  };
}
