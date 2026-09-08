/**
 * Honeyguide's agent-impact severity scale.
 *
 * Deliberately distinct from the conformance `impact` used by WCAG tooling
 * (minor / moderate / serious / critical), which measures how badly a barrier
 * affects a human against the success criteria. Honeyguide measures something
 * else: whether an autonomous agent can still OPERATE the page. A barrier can
 * be a minor conformance issue and a hard blocker for an agent, and the
 * reverse.
 *
 * Ordered from most to least severe:
 *   blocker  an agent cannot complete the task at this element
 *   serious  the agent will very likely fail or take a wrong action here
 *   moderate the agent can often recover, at a higher error rate
 *   advisory a best-practice signal, unlikely to block on its own
 */

export type AgentImpact = 'blocker' | 'serious' | 'moderate' | 'advisory';

export const AGENT_IMPACT = {
  BLOCKER: 'blocker',
  SERIOUS: 'serious',
  MODERATE: 'moderate',
  ADVISORY: 'advisory',
} as const satisfies Record<string, AgentImpact>;

/** The conformance scale used by axe-core, for the optional adapter. */
export type AxeImpact = 'critical' | 'serious' | 'moderate' | 'minor';

const SEVERITY_ORDER: readonly AgentImpact[] = ['advisory', 'moderate', 'serious', 'blocker'];

/** Numeric rank, higher is worse. Zero for an unrecognised level. */
export function impactRank(level: AgentImpact | null | undefined): number {
  if (level === null || level === undefined) return 0;
  return SEVERITY_ORDER.indexOf(level) + 1;
}

/** The worst level in a list, or null when the list is empty. */
export function worstImpact(
  levels: readonly (AgentImpact | null | undefined)[],
): AgentImpact | null {
  let worst: AgentImpact | null = null;
  for (const level of levels) {
    if (level != null && impactRank(level) > impactRank(worst)) worst = level;
  }
  return worst;
}

/** Map an agent impact onto axe's scale, so findings render in axe tooling. */
export function toAxeImpact(agentImpact: AgentImpact): AxeImpact {
  switch (agentImpact) {
    case 'blocker':
      return 'critical';
    case 'serious':
      return 'serious';
    case 'moderate':
      return 'moderate';
    case 'advisory':
      return 'minor';
  }
}
