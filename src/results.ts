/** Attach the Honeyguide metadata to each finding of the engine or of axe, and summarise it. */

import type { EnrichedNodeResult, NodeResult, RuleError, RuleResult } from './core/engine.js';
import { metaById } from './registry.js';
import type { AgentImpact } from './severity.js';
import { AGENT_IMPACT, worstImpact } from './severity.js';
import { isRecord, stringsOf } from './validate.js';

/** The number of findings for each agent-impact level. */
export type ImpactTally = Record<AgentImpact, number>;

/**
 * The metadata block of an enriched finding. For a rule of another source, each field is null and
 * `references` is empty.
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
 * A finding of one of the two engines. axe sets `impact` to null on `passes` and `inapplicable`.
 */
export interface EnrichedFinding extends Omit<RuleResult, 'honeyguide' | 'impact' | 'nodes'> {
  readonly impact: RuleResult['impact'] | null;
  readonly nodes: readonly EnrichedNodeResult[];
  readonly honeyguide: EnrichedFindingMeta;
}

/** The `honeyguide` summary block of a results object. */
export interface ResultsSummary {
  readonly version: 1;
  readonly violationCount: number;
  readonly incompleteCount: number;
  readonly byAgentImpact: ImpactTally;
  readonly worstAgentImpact: AgentImpact | null;
  readonly needsReviewByAgentImpact: ImpactTally;
  readonly worstNeedsReviewImpact: AgentImpact | null;
}

/** Not `extends ScanResults`: the metadata block of an `EnrichedFinding` can have null fields. */
export interface EnrichedResults {
  readonly violations: EnrichedFinding[];
  readonly incomplete: EnrichedFinding[];
  readonly passes: EnrichedFinding[];
  readonly inapplicable: EnrichedFinding[];
  /** The rules that threw during the scan. Empty for the results of axe. */
  readonly errors: readonly RuleError[];
  readonly honeyguide: ResultsSummary;
}

/** An object with sufficient shape of a results object to enrich. The results of axe fit. */
export interface EnrichableResults {
  readonly violations?: unknown;
  readonly incomplete?: unknown;
  readonly passes?: unknown;
  readonly inapplicable?: unknown;
  readonly errors?: unknown;
}

function emptyTally(): ImpactTally {
  return { blocker: 0, serious: 0, moderate: 0, advisory: 0 };
}

/** A rule that Honeyguide does not publish: a rule of axe, or of the caller. */
const FOREIGN_RULE: EnrichedFindingMeta = {
  agentImpact: null,
  wcag: null,
  failureCode: null,
  rationale: null,
  remediation: null,
  references: [],
};

const IMPACT_LEVELS: ReadonlySet<string> = new Set(Object.values(AGENT_IMPACT));

function isAgentImpact(value: unknown): value is AgentImpact {
  return typeof value === 'string' && IMPACT_LEVELS.has(value);
}

/** A record with the two fields that each reader of a finding needs. */
function isFindingShape(value: unknown): value is Record<string, unknown> {
  return isRecord(value) && typeof value['id'] === 'string' && Array.isArray(value['nodes']);
}

function optionalText(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function textOr(value: unknown, fallback: string): string {
  return typeof value === 'string' ? value : fallback;
}

/** The metadata block of one finding, with each declared field validated. */
function metaFor(finding: Record<string, unknown>): EnrichedFindingMeta {
  const carried = finding['honeyguide'];
  if (isRecord(carried) && isAgentImpact(carried['agentImpact'])) {
    return {
      agentImpact: carried['agentImpact'],
      wcag: optionalText(carried['wcag']),
      failureCode: optionalText(carried['failureCode']),
      rationale: optionalText(carried['rationale']),
      remediation: optionalText(carried['remediation']),
      references: stringsOf(carried['references']),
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

function axeImpact(value: unknown): EnrichedFinding['impact'] {
  if (typeof value !== 'string' || !AXE_IMPACTS.has(value)) return null;
  return value as RuleResult['impact'];
}

/**
 * axe writes a shadow-DOM target as a nested array. The selectors are joined with `>>>`, the
 * piercing combinator of Playwright and Puppeteer.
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

/** One node of a finding. The spread keeps `failureSummary` and the check detail of axe. */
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
    tags: stringsOf(finding['tags']),
    description: textOr(finding['description'], ''),
    help: textOr(finding['help'], ''),
    helpUrl: textOr(finding['helpUrl'], ''),
    nodes: Array.isArray(nodes) ? nodes.map(toNode) : [],
    honeyguide: metaFor(finding),
  };
}

function findingList(value: unknown): EnrichedFinding[] {
  if (!Array.isArray(value)) return [];
  return value.filter(isFindingShape).map(toFinding);
}

function toRuleError(value: unknown): RuleError | null {
  if (!isRecord(value) || typeof value['ruleId'] !== 'string') return null;
  const target = value['target'];
  return {
    ruleId: value['ruleId'],
    target: typeof target === 'string' ? target : null,
    // The engine names an error without a name `Error`, so an empty name gets the same.
    errorName: textOr(value['errorName'], '') || 'Error',
  };
}

function errorList(value: unknown): RuleError[] {
  if (!Array.isArray(value)) return [];
  return value.map(toRuleError).filter((entry): entry is RuleError => entry !== null);
}

function tally(findings: readonly EnrichedFinding[]): {
  counts: ImpactTally;
  worst: AgentImpact | null;
} {
  const counts = emptyTally();
  const levels: (AgentImpact | null)[] = [];
  for (const finding of findings) {
    const level = finding.honeyguide.agentImpact;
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
    errors: errorList(results.errors),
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
