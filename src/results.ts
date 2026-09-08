/**
 * Result post-processing shared by the standalone engine and the axe adapter:
 * attach Honeyguide metadata to each finding and summarise by agent impact.
 */

import type { HoneyguideFindingMeta, RuleResult, ScanResults } from './core/engine.js';
import { metaById } from './registry.js';
import type { AgentImpact } from './severity.js';
import { worstImpact } from './severity.js';
import { isRecord } from './validate.js';

export type ImpactTally = Record<AgentImpact, number>;

export interface ResultsSummary {
  readonly version: 1;
  readonly violationCount: number;
  readonly incompleteCount: number;
  readonly byAgentImpact: ImpactTally;
  readonly worstAgentImpact: AgentImpact | null;
  readonly needsReviewByAgentImpact: ImpactTally;
  readonly worstNeedsReviewImpact: AgentImpact | null;
}

export interface EnrichedResults extends ScanResults {
  readonly honeyguide: ResultsSummary;
}

/** Anything shaped enough like a results object to enrich, including axe's. */
interface EnrichableResults {
  readonly violations?: unknown;
  readonly incomplete?: unknown;
  readonly passes?: unknown;
  readonly inapplicable?: unknown;
}

function emptyTally(): ImpactTally {
  return { blocker: 0, serious: 0, moderate: 0, advisory: 0 };
}

function findingList(value: unknown): RuleResult[] {
  return Array.isArray(value) ? (value.filter(isRecord) as unknown as RuleResult[]) : [];
}

/** Attach Honeyguide metadata to findings that arrived without it (axe's do). */
function decorate(findings: readonly RuleResult[]): RuleResult[] {
  return findings.map((finding) => {
    // Findings from axe arrive without Honeyguide metadata, which is why this
    // exists; findings from the standalone engine already carry it.
    if ((finding.honeyguide as HoneyguideFindingMeta | undefined) !== undefined) return finding;
    const known = metaById.get(finding.id);
    if (known === undefined) return finding;
    return {
      ...finding,
      honeyguide: {
        agentImpact: known.agentImpact,
        wcag: known.wcag,
        failureCode: known.failureCode,
        rationale: known.rationale,
        remediation: known.remediation,
        references: known.references,
      },
    };
  });
}

function tally(findings: readonly RuleResult[]): {
  counts: ImpactTally;
  worst: AgentImpact | null;
} {
  const counts = emptyTally();
  const levels: (AgentImpact | null)[] = [];
  for (const finding of findings) {
    const level = (finding.honeyguide as HoneyguideFindingMeta | undefined)?.agentImpact ?? null;
    levels.push(level);
    if (level !== null) counts[level] += 1;
  }
  return { counts, worst: worstImpact(levels) };
}

/** Add the Honeyguide summary block to a results object. */
export function enrich(results: EnrichableResults): EnrichedResults {
  const violations = decorate(findingList(results.violations));
  const incomplete = decorate(findingList(results.incomplete));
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
