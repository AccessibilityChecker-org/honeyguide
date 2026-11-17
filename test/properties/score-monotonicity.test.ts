/**
 * A partial scan must never score better than a complete scan.
 *
 * `na` means "does not apply" and also "not measured". If the score excluded both, the removal of a
 * check that the full scan fails would raise the score.
 *
 * The property: over a descending series of budgets against one route table, the score, the tier
 * and each profile must not increase. An unmeasured check counts as zero and stays in the
 * denominator, so the reported score is a lower bound.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import { BudgetExceededError, TargetUnreachableError } from '../../src/errors.js';
import { TIERS, checkReadiness } from '../../src/readiness/index.js';
import type { ReadinessReport } from '../../src/readiness/report.js';
import { GOOD_ROUTES, MINIMAL_HOME, RICH_HOME } from '../support/fixtures.js';
import { stubResolver } from '../support/net.js';
import { routedFetch } from '../support/readiness.js';
import type { Routes } from '../support/readiness.js';

/** Descending, and wide enough to cross several coverage levels. */
const BUDGETS: readonly number[] = [250, 40, 35, 30, 25, 22, 18, 15, 13];

function tierRank(tier: string): number {
  const index = TIERS.findIndex((band) => band.id === tier);
  // `TIERS` is in order from best to worst, so a lower index is a better tier.
  return index === -1 ? TIERS.length : index;
}

/**
 * Route tables in which some starved checks pass and some fail. If each dropped check fails, an
 * exclusion raises the score. If each one passes, an exclusion lowers it and hides the fault.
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
  } catch (error) {
    // Below the measurable threshold the scan is refused outright, which is a
    // stricter answer than the property asks for. Each other error is a crash.
    if (error instanceof BudgetExceededError || error instanceof TargetUnreachableError) {
      return null;
    }
    throw error;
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
