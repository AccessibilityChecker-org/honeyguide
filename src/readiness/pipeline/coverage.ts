import { BudgetExceededError, TargetUnreachableError } from '../../errors.js';
import { isInapplicable } from '../scoring/buckets.js';
import type { ReadinessCheck } from '../report.js';
import type { ScanContext } from '../scan-types.js';

/**
 * With each check `na`, the report would give score 0 to a site that the scan did not measure. A
 * backstop: `assertReadable` rejects a homepage that did not answer.
 */
export function assertSomethingMeasured(
  context: ScanContext,
  checks: readonly ReadinessCheck[],
): void {
  if (checks.some((check) => check.status !== 'na')) return;
  const reason = context.budget.exhaustionReason ?? 'no check could be completed';
  throw new BudgetExceededError(
    `scanned ${context.origin} but measured nothing: ${reason}. ` +
      'Raise maxRequests/deadlineMs, or scan again.',
    { details: { origin: context.origin, checks: checks.length } },
  );
}

/**
 * The share of the weight that a scan must measure. Below it, a small sample scales to 100 and
 * scores higher than a full scan. Two thirds still accepts a scan that lost a few checks.
 */
const MIN_MEASURED_WEIGHT = 2 / 3;

export function assertEnoughMeasured(
  context: ScanContext,
  checks: readonly ReadinessCheck[],
): void {
  const applicable = checks.filter((check) => !isInapplicable(check));
  const total = applicable.reduce((sum, check) => sum + check.weight, 0);
  const measured = applicable
    .filter((check) => check.unmeasured !== true)
    .reduce((sum, check) => sum + check.weight, 0);
  if (total === 0 || measured / total >= MIN_MEASURED_WEIGHT) return;

  const percent = Math.round((measured / total) * 100);
  const shortfall =
    `scanned ${context.origin} but measured only ${percent}% of the applicable checks by weight` +
    ': a score from what is left would not describe the site.';
  const details = { origin: context.origin, measuredWeight: measured, applicableWeight: total };

  // The advice must match the cause: "raise maxRequests" for an origin that stopped answering makes
  // a caller that retries loop.
  const spent = context.budget.exhaustionReason;
  if (spent !== null) {
    throw new BudgetExceededError(
      `${shortfall} ${spent}. Raise maxRequests/deadlineMs/maxTotalBytes, or scan again.`,
      { details },
    );
  }
  throw new TargetUnreachableError(
    `${shortfall} Too many requests to ${context.origin} went unanswered. ` +
      'Check the domain, or scan again when it is responding.',
    { details },
  );
}
