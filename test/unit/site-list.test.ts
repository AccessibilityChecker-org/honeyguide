/** The comparison that the site list tool prints. */

import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import { TargetBlockedError, TargetUnreachableError } from '../../src/errors.js';
import { differences, resultOf } from '../../tools/site-list.js';
import type { SiteResult } from '../../tools/site-list.js';
import { MINIMAL_HOME } from '../support/fixtures.js';
import { scanRoutes } from '../support/readiness.js';

const SAVED: SiteResult = {
  score: 71.4,
  tier: 'operable',
  checks: { sitemap: 'pass', 'llms-txt': 'fail' },
};

describe('site list: the result of one scan', () => {
  it('keeps the score, the tier and the status of each check of a report', async () => {
    const report = await scanRoutes('https://site.example', { '/': { chunks: [MINIMAL_HOME] } });
    const result = await resultOf(() => Promise.resolve(report));
    assert.ok('score' in result);
    assert.equal(result.score, report.score);
    assert.equal(result.tier, report.tier);
    assert.equal(Object.keys(result.checks).length, report.checks.length);
    assert.equal(result.checks['server-rendered-content'], 'partial');
  });

  it('keeps the error code of a scan that gave no report, and how the site blocked it', async () => {
    const blocked = new TargetBlockedError(
      { access: 'forbidden', status: 403, vendor: 'Akamai' },
      'could not scan',
    );
    assert.deepEqual(await resultOf(() => Promise.reject(blocked)), {
      error: 'TARGET_BLOCKED',
      access: 'forbidden',
    });
    const unreachable = new TargetUnreachableError('no answer');
    assert.deepEqual(await resultOf(() => Promise.reject(unreachable)), {
      error: 'TARGET_UNREACHABLE',
    });
  });

  it('gives no result for an error that is a fault of the tool', async () => {
    await assert.rejects(() => resultOf(() => Promise.reject(new TypeError('not a function'))), {
      name: 'TypeError',
    });
  });
});

describe('site list: the differences from the saved result', () => {
  it('finds no difference in an equal result', () => {
    assert.deepEqual(differences(SAVED, structuredClone(SAVED)), []);
  });

  it('names the score and each check that changed', () => {
    const now: SiteResult = {
      score: 73.4,
      tier: 'operable',
      checks: { sitemap: 'partial', 'llms-txt': 'fail', 'agents-md': 'fail' },
    };
    assert.deepEqual(differences(SAVED, now), [
      'score 71.4 (operable) -> score 73.4 (operable)',
      'sitemap: pass -> partial',
      'agents-md: no check -> fail',
    ]);
  });

  it('names a check that changed when the score stays equal', () => {
    const now: SiteResult = { ...SAVED, checks: { sitemap: 'partial', 'llms-txt': 'partial' } };
    assert.deepEqual(differences(SAVED, now), [
      'sitemap: pass -> partial',
      'llms-txt: fail -> partial',
    ]);
  });

  it('names a check that the new result does not have', () => {
    const now: SiteResult = { ...SAVED, checks: { sitemap: 'pass' } };
    assert.deepEqual(differences(SAVED, now), ['llms-txt: fail -> no check']);
  });

  it('names a site that now blocks the scanner', () => {
    const now: SiteResult = { error: 'TARGET_BLOCKED', access: 'challenged' };
    assert.deepEqual(differences(SAVED, now), [
      'score 71.4 (operable) -> TARGET_BLOCKED (challenged)',
    ]);
  });

  it('names a site that has no saved result', () => {
    assert.deepEqual(differences(undefined, { error: 'TARGET_UNREACHABLE' }), [
      'no saved result; now TARGET_UNREACHABLE',
    ]);
  });
});
