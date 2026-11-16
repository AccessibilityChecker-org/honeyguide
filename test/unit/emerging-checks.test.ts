/**
 * The two checks for documents that almost no site has: the A2A agent card and
 * agents.json. The report still has their result, and the score does not count it.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import type { ReadinessReport } from '../../src/readiness/types.js';
import { GOOD_ROUTES } from '../support/fixtures.js';
import type { Routes } from '../support/readiness.js';
import { requireCheck, scanRoutes } from '../support/readiness.js';

const EMERGING_CHECKS = ['a2a-agent-card', 'agents-json'];

const WITH_BOTH_DOCUMENTS: Routes = {
  ...GOOD_ROUTES,
  '/.well-known/agent-card.json': {
    chunks: [JSON.stringify({ name: 'Store agent', url: 'https://store.example/a2a' })],
  },
  '/.well-known/agents.json': {
    chunks: [JSON.stringify({ flows: [{ id: 'order', description: 'Place an order' }] })],
  },
};

const scan = (routes: Routes): Promise<ReadinessReport> =>
  scanRoutes('https://store.example', routes);

describe('emerging checks: the agent card and agents.json', () => {
  it('reports each result in the emerging bucket with weight 0', async () => {
    const report = await scan(GOOD_ROUTES);
    for (const id of EMERGING_CHECKS) {
      const check = requireCheck(report, id);
      assert.equal(check.status, 'fail', id);
      assert.equal(check.bucket, 'emerging', id);
      assert.equal(check.weight, 0, id);
      assert.equal(check.impact, 'low', id);
    }
  });

  it('gives a site without the two documents the score of a site that has them', async () => {
    const [without, withBoth] = [await scan(GOOD_ROUTES), await scan(WITH_BOTH_DOCUMENTS)];
    for (const id of EMERGING_CHECKS) assert.equal(requireCheck(withBoth, id).status, 'pass', id);
    assert.equal(without.score, withBoth.score);
    assert.deepEqual(without.buckets.extended, withBoth.buckets.extended);
    assert.deepEqual(without.buckets.core, withBoth.buckets.core);
  });

  it('gives full points for the extended checks to a site that fails only these two', async () => {
    const report = await scan(GOOD_ROUTES);
    const failing = report.checks
      .filter((check) => check.bucket !== 'core' && check.status === 'fail')
      .map((check) => check.id);
    assert.deepEqual(failing, EMERGING_CHECKS);
    assert.equal(report.buckets.extended.earned, report.buckets.extended.available);
  });

  it('does not count the two checks in the score of an audience', async () => {
    const [without, withBoth] = [await scan(GOOD_ROUTES), await scan(WITH_BOTH_DOCUMENTS)];
    assert.deepEqual(without.profiles.api_tool_readiness, withBoth.profiles.api_tool_readiness);
    assert.deepEqual(requireCheck(without, 'agents-json').audiences, ['api_tool_readiness']);
  });
});
