/**
 * The agent-impact severity scale. It measures whether an agent can operate the page, not the
 * effect of a barrier on a person (the `impact` of WCAG tools).
 *
 *   blocker  an agent cannot complete the task at this element
 *   serious  the agent will very likely fail or take a wrong action
 *   moderate the agent can often recover, at a higher error rate
 *   advisory a best-practice signal, which does not block alone
 */

export type AgentImpact = 'blocker' | 'serious' | 'moderate' | 'advisory';

/** The agent-impact levels as constants. */
export const AGENT_IMPACT = {
  BLOCKER: 'blocker',
  SERIOUS: 'serious',
  MODERATE: 'moderate',
  ADVISORY: 'advisory',
} as const satisfies Record<string, AgentImpact>;

/** The conformance scale of axe-core, for the adapter. */
export type AxeImpact = 'critical' | 'serious' | 'moderate' | 'minor';

const SEVERITY_ORDER: readonly AgentImpact[] = ['advisory', 'moderate', 'serious', 'blocker'];

/** The rank as a number. Higher is worse. Zero for an unknown level. */
export function impactRank(level: AgentImpact | null | undefined): number {
  if (level === null || level === undefined) return 0;
  return SEVERITY_ORDER.indexOf(level) + 1;
}

/** The worst level in a list, or null for an empty list. */
export function worstImpact(
  levels: readonly (AgentImpact | null | undefined)[],
): AgentImpact | null {
  let worst: AgentImpact | null = null;
  for (const level of levels) {
    if (level != null && impactRank(level) > impactRank(worst)) worst = level;
  }
  return worst;
}

/** Map an agent impact to the scale of axe, so axe tools can show the findings. */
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
