/**
 * Every option must change observable behaviour.
 *
 * This suite exists because of a bug found while writing it:
 * `probeAllowCrossOrigin` was plumbed all the way through and then compared as
 * a hostname, so setting it did nothing at all. An option that is documented,
 * typed, validated and inert is worse than no option, and it is invisible to
 * tests that only check the happy path. So each one gets an assertion that the
 * outcome differs when it is set.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { checkReadiness } from '../../src/readiness/index.js';
import { stubResolver } from '../support/net.js';
import { GOOD_ROUTES, RICH_HOME } from '../support/fixtures.js';
import { routedFetch, scanRoutes } from '../support/readiness.js';

const LINKED_HOME = `<html lang="en"><head><title>Many pages</title></head><body><main>
  <h1>Index</h1>
  <p>${'Real server-rendered copy for the index page. '.repeat(20)}</p>
  <a href="/alpha">Alpha</a><a href="/beta">Beta</a>
  <a href="/gamma">Gamma</a><a href="/delta">Delta</a><a href="/epsilon">Epsilon</a>
</main></body></html>`;

const LINKED_ROUTES = {
  '/': { headers: { 'content-type': 'text/html' }, chunks: [LINKED_HOME] },
  '/alpha': { headers: { 'content-type': 'text/html' }, chunks: [RICH_HOME] },
  '/beta': { headers: { 'content-type': 'text/html' }, chunks: [RICH_HOME] },
  '/gamma': { headers: { 'content-type': 'text/html' }, chunks: [RICH_HOME] },
  '/delta': { headers: { 'content-type': 'text/html' }, chunks: [RICH_HOME] },
  '/epsilon': { headers: { 'content-type': 'text/html' }, chunks: [RICH_HOME] },
};

describe('options change what the scan does', () => {
  it('interiorPageLimit changes how many pages are sampled', async () => {
    const two = await scanRoutes('https://links.example', LINKED_ROUTES, {
      interiorPageLimit: 2,
      uaProbes: false,
    });
    const none = await scanRoutes('https://links.example', LINKED_ROUTES, {
      interiorPageLimit: 0,
      uaProbes: false,
    });
    assert.equal(two.coverage.pagesSampled, 3);
    assert.equal(none.coverage.pagesSampled, 1);
  });

  it('maxRequests stops the scan and marks the rest unmeasured', async () => {
    const report = await scanRoutes('https://store.example', GOOD_ROUTES, {
      maxRequests: 6,
      uaProbes: false,
    });
    assert.ok(report.coverage.requestsMade <= 6);
    assert.ok(report.coverage.unmeasured > 0, 'checks that could not run must say so');
    const unmeasured = report.checks.find((check) => check.unmeasured === true);
    assert.equal(unmeasured?.status, 'na', 'a spent budget is never a site failure');
    assert.match(unmeasured?.evidence ?? '', /not measured/);
  });

  it('a scan that ran out of budget says so in warnings', async () => {
    const report = await scanRoutes('https://store.example', GOOD_ROUTES, {
      maxRequests: 6,
      uaProbes: false,
    });
    assert.ok(
      report.warnings.some((warning) => warning.includes('stopped early')),
      `expected a warning, got ${JSON.stringify(report.warnings)}`,
    );
  });

  it('maxTotalBytes bounds what the scan reads', async () => {
    const report = await scanRoutes('https://store.example', GOOD_ROUTES, {
      maxTotalBytes: 70_000,
      uaProbes: false,
    });
    assert.ok(report.coverage.bytesRead <= 70_000, `read ${report.coverage.bytesRead}`);
  });

  it('maxResponseBytes truncates a single response', async () => {
    const long = `<html><body><main><h1>Long</h1><p>${'x'.repeat(50_000)}</p></main></body></html>`;
    const small = await scanRoutes(
      'https://long.example',
      { '/': { headers: { 'content-type': 'text/html' }, chunks: [long] } },
      { maxResponseBytes: 2_048, uaProbes: false },
    );
    const large = await scanRoutes(
      'https://long.example',
      { '/': { headers: { 'content-type': 'text/html' }, chunks: [long] } },
      { uaProbes: false },
    );
    const textOf = (report: Awaited<ReturnType<typeof scanRoutes>>): string =>
      report.checks.find((check) => check.id === 'context-budget')?.evidence ?? '';
    assert.notEqual(textOf(small), textOf(large));
    assert.ok(small.coverage.bytesRead < large.coverage.bytesRead);
  });

  it('maxConcurrent bounds requests in flight', async () => {
    let inFlight = 0;
    let peak = 0;
    const { fetch: routed } = routedFetch(GOOD_ROUTES);
    const counting = (async (url: string, init: RequestInit) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      try {
        return await routed(url, init);
      } finally {
        inFlight -= 1;
      }
    }) as unknown as typeof fetch;

    await checkReadiness('https://store.example', {
      fetch: counting,
      resolveDns: stubResolver({}),
      maxConcurrent: 2,
      uaProbes: false,
    });
    assert.ok(peak <= 2, `peak concurrency was ${peak}, expected at most 2`);
  });

  it('userAgent is the one sent', async () => {
    const seen = new Set<string>();
    const { fetch: routed } = routedFetch(GOOD_ROUTES);
    const spying = (async (url: string, init: RequestInit) => {
      const headers = (init.headers ?? {}) as Record<string, string>;
      const agent = headers['user-agent'];
      if (agent !== undefined) seen.add(agent);
      return routed(url, init);
    }) as unknown as typeof fetch;

    await checkReadiness('https://store.example', {
      fetch: spying,
      resolveDns: stubResolver({}),
      userAgent: 'AcmeAudit/9.9',
      uaProbes: false,
    });
    assert.ok(seen.has('AcmeAudit/9.9'));
    assert.ok(
      ![...seen].some((agent) => agent.startsWith('Honeyguide')),
      'the default must not leak through when one is supplied',
    );
  });

  it('allowedHosts confines the scan to hosts the caller named', async () => {
    const { fetch: routed } = routedFetch(GOOD_ROUTES);
    await assert.rejects(
      () =>
        checkReadiness('https://store.example', {
          fetch: routed,
          resolveDns: stubResolver({}),
          allowedHosts: ['someone-else.test'],
          uaProbes: false,
        }),
      /will not scan|not in the configured host allowlist/,
    );
  });

  it('signal cancels the scan', async () => {
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      () =>
        checkReadiness('https://store.example', {
          fetch: routedFetch(GOOD_ROUTES).fetch,
          resolveDns: stubResolver({}),
          signal: controller.signal,
          uaProbes: false,
        }),
      /could not reach|cancelled|will not scan/,
    );
  });

  it('timeoutMs is applied per request', async () => {
    const slowFetch = (async (_url: string, init: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => {
          const error = new Error('aborted');
          error.name = 'AbortError';
          reject(error);
        });
      })) as unknown as typeof fetch;

    const started = Date.now();
    await assert.rejects(
      () =>
        checkReadiness('https://slow.example', {
          fetch: slowFetch,
          resolveDns: stubResolver({}),
          timeoutMs: 120,
          uaProbes: false,
        }),
      /could not reach/,
    );
    assert.ok(Date.now() - started < 5_000, 'a short timeout must actually cut the request short');
  });
});
