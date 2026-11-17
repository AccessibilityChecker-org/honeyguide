import { errorMessage } from '../../errors.js';
import { CHECKS, GUIDANCE } from '../checks/registry.js';
import { checkImpact } from '../scoring/buckets.js';
import { describeResponse } from '../analysis/responses.js';
import type {
  CheckDefinition,
  CheckGuidance,
  CheckId,
  CheckResult,
  CheckStatus,
  GuidanceEntry,
  ReadinessCheck,
  ScanContext,
} from '../types.js';

const VALID_STATUSES: ReadonlySet<string> = new Set(['pass', 'partial', 'fail', 'na']);

/**
 * The checks that grade only the HTML of the page. A page that does not answer
 * with HTTP 2xx gives them an error page, and an agent gets that page too.
 */
const PAGE_HTML_CHECKS: ReadonlySet<CheckId> = new Set<CheckId>([
  'meta-robots-indexable',
  'document-metadata',
  'heading-hierarchy',
  'semantic-landmarks',
  'link-text-quality',
  'img-alt-coverage',
  'json-ld',
  'high-value-schema',
  'org-schema-completeness',
  'content-freshness',
]);

function isCheckResult(value: unknown): value is CheckResult {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as { status?: unknown; evidence?: unknown };
  return (
    typeof candidate.status === 'string' &&
    VALID_STATUSES.has(candidate.status) &&
    typeof candidate.evidence === 'string'
  );
}

export async function runChecks(context: ScanContext): Promise<ReadinessCheck[]> {
  const results: ReadinessCheck[] = [];
  for (const [position, definition] of CHECKS.entries()) {
    results.push(await runCheckAt(context, definition, position));
  }
  return results;
}

/** Report the progress of a check, `position` being its index in `CHECKS`, then run it. */
export async function runCheckAt(
  context: ScanContext,
  definition: CheckDefinition,
  position: number,
): Promise<ReadinessCheck> {
  context.options.onProgress({
    phase: 'check',
    id: definition.id,
    name: definition.name,
    index: position + 1,
    total: CHECKS.length,
  });
  return unreadPage(context, definition) ?? (await runOneCheck(context, definition));
}

/** The result of a check that grades the HTML of a page that gave no HTML, or null. */
function unreadPage(context: ScanContext, definition: CheckDefinition): ReadinessCheck | null {
  if (context.page.ok || !PAGE_HTML_CHECKS.has(definition.id)) return null;
  const evidence = `${describeResponse(context.page)}, so the scanner did not read its HTML`;
  return buildCheck(definition, { status: 'fail', evidence }, false);
}

/**
 * Run a check. A check that cannot run is `na` and `unmeasured`, never `fail`. A spent budget does
 * not stop the checks that read only the homepage, so the check runs, and is unmeasured only if the
 * budget refused one of its requests.
 */
async function runOneCheck(
  context: ScanContext,
  definition: CheckDefinition,
): Promise<ReadinessCheck> {
  const refusalsBefore = context.budget.refusals;
  context.access.reset();

  let result: CheckResult;
  try {
    const raw: unknown = await definition.run(context);
    if (!isCheckResult(raw)) {
      throw new TypeError(`check returned ${typeof raw} instead of a { status, evidence } result`);
    }
    result = raw;
  } catch (error) {
    const exhausted = context.budget.exhaustionReason;
    if (exhausted !== null) return unmeasuredCheck(definition, exhausted);
    const reason = errorMessage(error);
    context.warnings.push(`${definition.id} could not be measured: ${reason}`);
    return unmeasuredCheck(definition, reason);
  }

  if (context.access.touched() || context.budget.refusals > refusalsBefore) {
    const reason =
      context.budget.exhaustionReason ??
      context.access.reason() ??
      'a request this check needed was not sent';
    return unmeasuredCheck(definition, reason);
  }
  return buildCheck(definition, result, result.unmeasured === true);
}

function unmeasuredCheck(definition: CheckDefinition, reason: string): ReadinessCheck {
  return buildCheck(definition, { status: 'na', evidence: `not measured: ${reason}` }, true);
}

function buildCheck(
  definition: CheckDefinition,
  result: CheckResult,
  unmeasured: boolean,
): ReadinessCheck {
  const guidance = GUIDANCE[definition.id];
  return {
    id: definition.id,
    name: definition.name,
    category: definition.category,
    bucket: definition.bucket,
    weight: definition.weight,
    impact: checkImpact(definition.weight, definition.bucket),
    audiences: definition.audiences,
    standards: guidance.standards,
    wcag: guidance.wcag ?? null,
    status: result.status,
    evidence: result.evidence,
    ...(unmeasured ? { unmeasured: true } : {}),
    ...advice(definition, result, guidance),
  };
}

/** The parts of a check that tell the user what to fix. A `na` check has none. */
function advice(
  definition: CheckDefinition,
  result: CheckResult,
  guidance: GuidanceEntry,
): Partial<Pick<ReadinessCheck, 'problem' | 'remediation' | 'guidance'>> {
  const { status } = result;
  if (status !== 'fail' && status !== 'partial') return {};
  return {
    problem: result.problem ?? problemFor(status, guidance),
    remediation: definition.remediation,
    guidance: fixSteps(guidance),
  };
}

/** A partial result is not a failure: a site with no robots.txt allows crawlers by default. */
function problemFor(status: CheckStatus, guidance: GuidanceEntry): string {
  if (status === 'partial' && guidance.partialProblem !== undefined) {
    return guidance.partialProblem;
  }
  return guidance.problem;
}

function fixSteps(guidance: GuidanceEntry): CheckGuidance {
  return {
    meaning: guidance.meaning,
    steps: guidance.steps,
    ...(guidance.good === undefined ? {} : { good: guidance.good }),
    ...(guidance.bad === undefined ? {} : { bad: guidance.bad }),
    ...(guidance.docs === undefined ? {} : { docs: guidance.docs }),
  };
}
