/**
 * `verifyCheck` runs one check. Its result must be the result that a full
 * scan gives for that check, with fewer requests when the check allows it.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import { checkReadiness, verifyCheck } from '../../src/readiness/index.js';
import type { ReadinessOptions, ScanProgress } from '../../src/readiness/index.js';
import { honeyguideError } from '../support/errors.js';
import { APP_SHELL, GOOD_ROUTES, MINIMAL_HOME } from '../support/fixtures.js';
import { stubResolver } from '../support/net.js';
import { routedFetch, withFixedProbePaths } from '../support/readiness.js';
import type { Routes } from '../support/readiness.js';

const SITE = 'https://store.example';

const html = (body: string): Routes[string] => ({
  headers: { 'content-type': 'text/html' },
  chunks: [body],
});

const SITES: Readonly<Record<string, Routes>> = {
  'a site with each file': GOOD_ROUTES,
  'a site with a homepage only': { '/': html(MINIMAL_HOME) },
  'a site with an empty app shell': { '/': html(APP_SHELL), '/robots.txt': { chunks: [''] } },
  'a site with a homepage that answers HTTP 404': {
    '/': { status: 404, headers: { 'content-type': 'text/html' }, chunks: [MINIMAL_HOME] },
  },
};

function scan(routes: Routes): { options: ReadinessOptions; requests: () => number } {
  const routed = routedFetch(routes);
  return {
    options: { fetch: routed.fetch, resolveDns: stubResolver({}) },
    requests: () => routed.requests.length,
  };
}

describe('readiness: verifyCheck', () => {
  for (const [name, routes] of Object.entries(SITES)) {
    it(`gives the result of a full scan for each check, on ${name}`, async () => {
      const report = await checkReadiness(SITE, scan(routes).options);
      for (const expected of report.checks) {
        const verified = await verifyCheck(SITE, expected.id, scan(routes).options);
        assert.deepEqual(
          withFixedProbePaths(verified.check),
          withFixedProbePaths(expected),
          expected.id,
        );
        assert.equal(verified.site, report.site);
        assert.equal(verified.finalUrl, report.finalUrl);
      }
    });
  }

  it('sends one request for a check that reads the homepage only', async () => {
    const { options, requests } = scan(GOOD_ROUTES);
    const verified = await verifyCheck(SITE, 'document-metadata', options);
    assert.equal(verified.check.status, 'pass');
    assert.equal(requests(), 1);
    assert.equal(verified.requestsMade, 1);
  });

  it('sends one request also when that check fails', async () => {
    const { options, requests } = scan({ '/': html(MINIMAL_HOME) });
    const verified = await verifyCheck(SITE, 'json-ld', options);
    assert.equal(verified.check.status, 'fail');
    assert.equal(requests(), 1);
  });

  it('sends the requests of a full scan for a check that needs another file, and counts them', async () => {
    const full = scan(GOOD_ROUTES);
    const report = await checkReadiness(SITE, full.options);

    const { options, requests } = scan(GOOD_ROUTES);
    const verified = await verifyCheck(SITE, 'llms-txt', options);
    assert.equal(verified.check.status, 'pass');
    assert.equal(verified.check.unmeasured, undefined);
    assert.equal(requests(), 1 + report.coverage.requestsMade);
    assert.equal(verified.requestsMade, requests());
  });

  it('needs one request for a check of the page, and more for a check of a site file', async () => {
    const requestsFor = async (id: string): Promise<number> => {
      const { options, requests } = scan(GOOD_ROUTES);
      await verifyCheck(SITE, id, options);
      return requests();
    };
    const ofThePage = [
      'heading-hierarchy',
      'semantic-landmarks',
      'link-text-quality',
      'img-alt-coverage',
      'security-headers',
      'json-ld',
    ];
    for (const id of ofThePage) assert.equal(await requestsFor(id), 1, id);
    for (const id of ['sitemap', 'trust-pages', 'agent-ua-reachability', 'openapi-spec']) {
      assert.ok((await requestsFor(id)) > 1, id);
    }
  });

  it('gives the progress of both steps, with the place of the check in the report', async () => {
    const seen: ScanProgress[] = [];
    const { options } = scan(GOOD_ROUTES);
    const report = await checkReadiness(SITE, scan(GOOD_ROUTES).options);
    await verifyCheck(SITE, 'llms-txt', {
      ...options,
      onProgress: (progress) => seen.push(progress),
    });
    assert.deepEqual(
      seen.map((progress) => progress.phase),
      ['homepage', 'check', 'homepage', 'site', 'check'],
    );
    assert.deepEqual(seen[1], {
      phase: 'check',
      id: 'llms-txt',
      name: 'llms.txt guide',
      index: report.checks.findIndex((check) => check.id === 'llms-txt') + 1,
      total: report.checks.length,
    });
  });

  it('refuses an id that no check has, and sends no request', async () => {
    const { options, requests } = scan(GOOD_ROUTES);
    await assert.rejects(
      verifyCheck(SITE, 'sitemaps', options),
      honeyguideError('INVALID_ARGUMENT', { checkId: 'sitemaps' }),
    );
    assert.equal(requests(), 0);
  });

  it('gives the error of a scan when the site blocks the scanner, after one request', async () => {
    const { options, requests } = scan({ '/': { status: 403, chunks: ['Forbidden'] } });
    await assert.rejects(verifyCheck(SITE, 'llms-txt', options), honeyguideError('TARGET_BLOCKED'));
    assert.equal(requests(), 1);
  });

  it('runs no MCP session, also with `probe`', async () => {
    const routed = routedFetch(GOOD_ROUTES);
    await verifyCheck(SITE, 'mcp-discovery', {
      fetch: routed.fetch,
      resolveDns: stubResolver({}),
      probe: true,
    });
    assert.deepEqual(
      routed.requests.filter((request) => request.method !== 'GET'),
      [],
    );
  });
});
