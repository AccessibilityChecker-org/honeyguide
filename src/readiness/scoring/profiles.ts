import { CHECK_DEFINITIONS } from '../checks/registry.js';
import type { AudienceKey, CheckId, ProfileScore, ReadinessCheck } from '../report.js';
import { isInapplicable, tally } from './buckets.js';

/** The audiences that get a sub-score, with a label and a meaning. */
export const AUDIENCES: Readonly<Record<AudienceKey, { label: string; meaning: string }>> = {
  ai_search_visibility: {
    label: 'AI search',
    meaning:
      'Assistants that answer questions about you from what they have read: ChatGPT, Perplexity, Google AI Overviews. These checks are about being found, read and quoted correctly.',
  },
  browser_agent_usability: {
    label: 'Browser agents',
    meaning:
      'Agents that open your site and work through it like a person would, clicking and reading as they go. These checks are about whether the page holds up when nobody is looking at it.',
  },
  api_tool_readiness: {
    label: 'Tool agents',
    meaning:
      'Agents that call your API directly instead of driving your website: faster for the customer and far less likely to break. These checks are about whether that route exists and can be found.',
  },
  agentic_commerce: {
    label: 'Shopping agents',
    meaning:
      "Shopping and price agents that compare, choose and buy on a customer's behalf. These checks are about whether your prices and checkout are readable by a machine.",
  },
};

/** Which checks feed each audience sub-score. A check in none is foundational. */
export const PROFILES: Readonly<Record<AudienceKey, readonly CheckId[]>> = {
  ai_search_visibility: idsFor('ai_search_visibility'),
  browser_agent_usability: idsFor('browser_agent_usability'),
  api_tool_readiness: idsFor('api_tool_readiness'),
  agentic_commerce: idsFor('agentic_commerce'),
};

function idsFor(audience: AudienceKey): readonly CheckId[] {
  return CHECK_DEFINITIONS.filter((check) => check.audiences.includes(audience)).map(
    (check) => check.id,
  );
}

/** The audiences whose sub-score counts this check. */
export function audiencesFor(id: string): readonly AudienceKey[] {
  return CHECK_DEFINITIONS.find((check) => check.id === id)?.audiences ?? [];
}

export function computeProfiles(
  checks: readonly ReadinessCheck[],
): Readonly<Record<AudienceKey, ProfileScore>> {
  const byId = new Map(checks.map((check) => [check.id, check]));
  const entries = (Object.keys(PROFILES) as AudienceKey[]).map((audience) => {
    const counted = PROFILES[audience]
      .map((id) => byId.get(id))
      .filter(
        (check): check is ReadinessCheck =>
          check !== undefined && check.bucket !== 'emerging' && !isInapplicable(check),
      );
    if (counted.length === 0) return [audience, { score: null, applicable: 0 }] as const;

    const { weight, earned, unmeasured } = tally(counted);
    return [
      audience,
      {
        score: Math.round((earned / weight) * 100),
        applicable: counted.length - unmeasured,
        ...(unmeasured === 0 ? {} : { unmeasured }),
      },
    ] as const;
  });
  return Object.fromEntries(entries) as Readonly<Record<AudienceKey, ProfileScore>>;
}
