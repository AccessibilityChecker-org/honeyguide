/**
 * Result post-processing shared by the standalone engine and the axe adapter:
 * attach Honeyguide metadata to each finding and summarise by agent impact.
 */

import type { EnrichedNodeResult, NodeResult, RuleResult } from './core/engine.js';
import { metaById } from './registry.js';
import type { AgentImpact } from './severity.js';
import { AGENT_IMPACT, worstImpact } from './severity.js';
import { isRecord } from './validate.js';

export type ImpactTally = Record<AgentImpact, number>;

/**
 * The metadata block on an enriched finding.
 *
 * Wider than `HoneyguideFindingMeta` because `enrich` also takes axe's results,
 * and axe's own rules are not Honeyguide rules: there is no agent impact to
 * state for `image-alt`. The block is always present, so the type does not
 * promise something the value may not have; its fields are null when the
 * finding came from a rule Honeyguide does not know.
 */
export interface EnrichedFindingMeta {
  readonly agentImpact: AgentImpact | null;
  readonly wcag: string | null;
  readonly failureCode: string | null;
  readonly rationale: string | null;
  readonly remediation: string | null;
  readonly references: readonly string[];
}

/**
 * A finding from either engine, with its metadata block guaranteed.
 *
 * `impact` is nullable here and not on `RuleResult`, because axe sets it to
 * null on `passes` and `inapplicable` entries. Declaring it non-nullable meant
 * either publishing a lie or inventing a severity: a passing axe rule was
 * reported as `moderate`, in a field a consumer will sort or route on.
 */
export interface EnrichedFinding extends Omit<RuleResult, 'honeyguide' | 'impact' | 'nodes'> {
  readonly impact: RuleResult['impact'] | null;
  readonly nodes: readonly EnrichedNodeResult[];
  readonly honeyguide: EnrichedFindingMeta;
}

export interface ResultsSummary {
  readonly version: 1;
  readonly violationCount: number;
  readonly incompleteCount: number;
  readonly byAgentImpact: ImpactTally;
  readonly worstAgentImpact: AgentImpact | null;
  readonly needsReviewByAgentImpact: ImpactTally;
  readonly worstNeedsReviewImpact: AgentImpact | null;
}

/**
 * Deliberately not `extends ScanResults`: every finding list is widened to
 * `EnrichedFinding`, whose metadata block may be null-filled for a rule
 * Honeyguide does not publish, and `ScanResults` promises a complete one.
 */
export interface EnrichedResults {
  readonly violations: EnrichedFinding[];
  readonly incomplete: EnrichedFinding[];
  readonly passes: EnrichedFinding[];
  readonly inapplicable: EnrichedFinding[];
  readonly honeyguide: ResultsSummary;
}

/** Anything shaped enough like a results object to enrich, including axe's. */
export interface EnrichableResults {
  readonly violations?: unknown;
  readonly incomplete?: unknown;
  readonly passes?: unknown;
  readonly inapplicable?: unknown;
}

function emptyTally(): ImpactTally {
  return { blocker: 0, serious: 0, moderate: 0, advisory: 0 };
}

/** A rule Honeyguide does not publish: axe's own, or a caller's. */
const FOREIGN_RULE: EnrichedFindingMeta = {
  agentImpact: null,
  wcag: null,
  failureCode: null,
  rationale: null,
  remediation: null,
  references: [],
};

const IMPACT_LEVELS: ReadonlySet<string> = new Set(Object.values(AGENT_IMPACT));

/** Is this one of the four impact levels, rather than any string a caller supplied? */
function isAgentImpact(value: unknown): value is AgentImpact {
  return typeof value === 'string' && IMPACT_LEVELS.has(value);
}

/**
 * A record that carries the two fields every reader of a finding needs.
 *
 * Anything else in the results array is not a finding. Casting it into the
 * return type instead would publish a value the declared type describes
 * incorrectly, which is how a caller reading `finding.honeyguide.agentImpact`
 * got a TypeError out of a function whose type said it could not happen.
 */
function isFindingShape(value: unknown): value is Record<string, unknown> {
  return isRecord(value) && typeof value['id'] === 'string' && Array.isArray(value['nodes']);
}

function optionalText(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function textOr(value: unknown, fallback: string): string {
  return typeof value === 'string' ? value : fallback;
}

function stringArray(value: unknown): readonly string[] {
  return Array.isArray(value) ? value.filter((entry) => typeof entry === 'string') : [];
}

/**
 * The metadata block for one finding, with EVERY declared field checked.
 *
 * Validating only `agentImpact` and passing the rest through left
 * `references: readonly string[]` — non-optional and non-nullable — as
 * `undefined` on a caller-supplied partial block, so `references.length` threw
 * out of a function whose type says it cannot. That is the same defect this
 * function exists to prevent, one field over.
 */
function metaFor(finding: Record<string, unknown>): EnrichedFindingMeta {
  const carried = finding['honeyguide'];
  if (isRecord(carried) && isAgentImpact(carried['agentImpact'])) {
    return {
      agentImpact: carried['agentImpact'],
      wcag: optionalText(carried['wcag']),
      failureCode: optionalText(carried['failureCode']),
      rationale: optionalText(carried['rationale']),
      remediation: optionalText(carried['remediation']),
      references: stringArray(carried['references']),
    };
  }
  const known = metaById.get(String(finding['id']));
  if (known === undefined) return FOREIGN_RULE;
  return {
    agentImpact: known.agentImpact,
    wcag: known.wcag,
    failureCode: known.failureCode,
    rationale: known.rationale,
    remediation: known.remediation,
    references: known.references,
  };
}

const AXE_IMPACTS: ReadonlySet<string> = new Set(['minor', 'moderate', 'serious', 'critical']);

/** The declared severity, or null when there is none. Never a substitute. */
function axeImpact(value: unknown): EnrichedFinding['impact'] {
  if (typeof value !== 'string' || !AXE_IMPACTS.has(value)) return null;
  return value as RuleResult['impact'];
}

/**
 * One node of a finding: the declared fields guaranteed, everything else kept.
 *
 * The spread matters. Rebuilding the node from its declared fields alone
 * dropped `failureSummary` — axe's primary human-readable remediation string —
 * along with its `any`/`all`/`none` check detail and per-node impact, for
 * every consumer of `honeyguide/axe`. `enrich` is documented as taking axe's
 * results, so it must not quietly narrow them.
 */
/**
 * axe writes a shadow-DOM target as a nested array — `[['#host', 'button']]`,
 * one selector per shadow boundary. Filtering to strings dropped those nodes'
 * targets entirely; they are kept as one selector per boundary joined with
 * `>>>`, the piercing combinator Playwright and Puppeteer understand.
 */
function targetSelectors(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return [];
  const selectors: string[] = [];
  for (const entry of value) {
    if (typeof entry === 'string') selectors.push(entry);
    else if (Array.isArray(entry)) {
      const parts = entry.filter((part): part is string => typeof part === 'string');
      if (parts.length > 0) selectors.push(parts.join(' >>> '));
    }
  }
  return selectors;
}

function toNode(value: unknown): EnrichedNodeResult {
  if (!isRecord(value)) return { target: [], html: '', data: null, relatedTargets: [] };
  return {
    ...value,
    target: targetSelectors(value['target']),
    html: textOr(value['html'], ''),
    data: isRecord(value['data']) ? (value['data'] as NodeResult['data']) : null,
    relatedTargets: targetSelectors(value['relatedTargets']),
    ...(typeof value['message'] === 'string' ? { message: value['message'] } : {}),
  };
}

function toFinding(finding: Record<string, unknown>): EnrichedFinding {
  const nodes = finding['nodes'];
  return {
    ...finding,
    id: String(finding['id']),
    impact: axeImpact(finding['impact']),
    tags: stringArray(finding['tags']),
    description: textOr(finding['description'], ''),
    help: textOr(finding['help'], ''),
    helpUrl: textOr(finding['helpUrl'], ''),
    nodes: Array.isArray(nodes) ? nodes.map(toNode) : [],
    honeyguide: metaFor(finding),
  };
}

/** The findings in one bucket, each with its metadata block attached. */
function findingList(value: unknown): EnrichedFinding[] {
  if (!Array.isArray(value)) return [];
  return value.filter(isFindingShape).map(toFinding);
}

function tally(findings: readonly EnrichedFinding[]): {
  counts: ImpactTally;
  worst: AgentImpact | null;
} {
  const counts = emptyTally();
  const levels: (AgentImpact | null)[] = [];
  for (const finding of findings) {
    // `enrich` accepts anything shaped enough like a results object, so the
    // level is caller data. Incrementing it unchecked wrote `NaN` under a key
    // outside ImpactTally — the declared return type — and the finding then
    // vanished from the summary instead of being counted.
    const level = isAgentImpact(finding.honeyguide.agentImpact)
      ? finding.honeyguide.agentImpact
      : null;
    levels.push(level);
    if (level !== null) counts[level] += 1;
  }
  return { counts, worst: worstImpact(levels) };
}

/** Add the Honeyguide summary block to a results object. */
export function enrich(results: EnrichableResults): EnrichedResults {
  const violations = findingList(results.violations);
  const incomplete = findingList(results.incomplete);
  const violationTally = tally(violations);
  const incompleteTally = tally(incomplete);

  return {
    ...results,
    violations,
    incomplete,
    passes: findingList(results.passes),
    inapplicable: findingList(results.inapplicable),
    honeyguide: {
      version: 1,
      violationCount: violations.length,
      incompleteCount: incomplete.length,
      byAgentImpact: violationTally.counts,
      worstAgentImpact: violationTally.worst,
      needsReviewByAgentImpact: incompleteTally.counts,
      worstNeedsReviewImpact: incompleteTally.worst,
    },
  };
}
