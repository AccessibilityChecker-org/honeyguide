/**
 * A partial scan must never read better than a complete one.
 *
 * Twice now the scoring has rescaled each bucket over "every check that is not
 * `na`", and `na` covers both "does not apply" and "could not be measured". So
 * dropping a check the honest scan FAILS raised the score: one unmeasured core
 * check out of fifteen took a site from 83.2 "Operable with friction" to 85.9
 * "Agent-ready" on 92% of the weight measured. The first fix bounded the range
 * where that could happen instead of removing it, and the pass after it found
 * the same defect above the bound.
 *
 * The property is the one thing that cannot be satisfied by bounding: over a
 * descending ladder of budgets against one route table, the score, the tier
 * and every profile must be non-increasing. An unmeasured check counts as zero
 * and stays in the denominator, which makes the reported score a lower bound.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import { TIERS, checkReadiness } from '../../src/readiness/index.js';
import type { ReadinessReport } from '../../src/readiness/types.js';
import { GOOD_ROUTES, MINIMAL_HOME, RICH_HOME } from '../support/fixtures.js';
import { stubResolver } from '../support/net.js';
import { routedFetch } from '../support/readiness.js';
import type { Routes } from '../support/readiness.js';

/** Descending, and wide enough to cross several coverage levels. */
const BUDGETS: readonly number[] = [250, 40, 35, 30, 25, 22, 18, 15, 13];

function tierRank(tier: string): number {
  const index = TIERS.findIndex((band) => band.id === tier);
  // TIERS runs best-first, so a lower index is a better tier.
  return index === -1 ? TIERS.length : index;
}

/**
 * Route tables chosen so the starved checks are a MIX of passing and failing.
 *
 * If every dropped check would have failed, excluding it inflates; if every
 * one would have passed, excluding it deflates and the bug hides. A fixture
 * where they differ is what makes the ladder discriminating.
 */
const SITES: readonly { readonly what: string; readonly routes: Routes }[] = [
  { what: 'a well-built store', routes: GOOD_ROUTES },
  {
    what: 'a store missing its sitemap, llms.txt and AGENTS.md',
    routes: Object.fromEntries(
      Object.entries(GOOD_ROUTES).filter(
        ([path]) => !['/sitemap.xml', '/llms.txt', '/AGENTS.md'].includes(path),
      ),
    ),
  },
  {
    what: 'a rich homepage and nothing else',
    routes: { '/': { headers: { 'content-type': 'text/html' }, chunks: [RICH_HOME] } },
  },
  {
    what: 'a minimal homepage and nothing else',
    routes: { '/': { headers: { 'content-type': 'text/html' }, chunks: [MINIMAL_HOME] } },
  },
];

async function scanAt(routes: Routes, maxRequests: number): Promise<ReadinessReport | null> {
  try {
    return await checkReadiness('https://ladder.example', {
      fetch: routedFetch(routes).fetch,
      resolveDns: stubResolver({}),
      uaProbes: false,
      maxRequests,
    });
  } catch {
    // Below the measurable threshold the scan is refused outright, which is a
    // stricter answer than the property asks for.
    return null;
  }
}

describe('property: a partial scan never scores higher than a complete one', () => {
  for (const site of SITES) {
    it(site.what, async () => {
      const full = await scanAt(site.routes, 250);
      assert.ok(full !== null, 'the full scan must produce a report');

      const violations: string[] = [];
      let sawStarvation = false;

      for (const maxRequests of BUDGETS) {
        const partial = await scanAt(site.routes, maxRequests);
        if (partial === null) continue;
        if (partial.coverage.unmeasured > 0) sawStarvation = true;

        if (partial.score > full.score + 0.05) {
          violations.push(
            `maxRequests ${maxRequests}: score ${partial.score} > full ${full.score} ` +
              `(${partial.coverage.unmeasured} unmeasured)`,
          );
        }
        if (tierRank(partial.tier) < tierRank(full.tier)) {
          violations.push(
            `maxRequests ${maxRequests}: tier ${partial.tier} is better than full ${full.tier}`,
          );
        }
        for (const [audience, profile] of Object.entries(partial.profiles)) {
          const complete = full.profiles[audience as keyof typeof full.profiles];
          if (profile.score !== null && complete.score !== null && profile.score > complete.score) {
            violations.push(
              `maxRequests ${maxRequests}: profile ${audience} ${profile.score} > full ${complete.score}`,
            );
          }
        }
      }

      assert.ok(sawStarvation, 'no budget on the ladder starved a check, so this proves nothing');
      assert.deepEqual(
        violations,
        [],
        `coverage falling made the report read better:\n  ${violations.join('\n  ')}`,
      );
    });
  }
});
