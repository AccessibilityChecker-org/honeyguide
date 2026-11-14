/**
 * The origin / page split: one origin scan, many cheap page scans.
 *
 * A scanner that audits every page of a site called `checkReadiness` per page
 * and re-fetched the whole origin -- robots, sitemap, well-known documents,
 * trust pages, user-agent probes, interior sample -- forty times for one
 * domain. `scanOrigin` does that once; `scanPage` costs one request. And
 * `checkReadiness` is the two composed, so it must still produce the report
 * it always did.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import { InvalidArgumentError } from '../../src/errors.js';
import { checkReadiness, scanOrigin, scanPage } from '../../src/readiness/index.js';
import type { ReadinessReport } from '../../src/readiness/types.js';
import { GOOD_ROUTES, RICH_HOME } from '../support/fixtures.js';
import { stubResolver } from '../support/net.js';
import { routedFetch } from '../support/readiness.js';
import type { Routes } from '../support/readiness.js';

/** Everything in a report that is a fact about the site, not about this run. */
function verdicts(report: ReadinessReport): unknown {
  const rest: Record<string, unknown> = { ...report };
  delete rest['checkedAt'];
  delete rest['coverage'];
  return {
    ...rest,
    checks: report.checks.map(({ id, status, evidence, unmeasured }) => ({
      id,
      status,
      // Two scans request two paths for a page that does not exist: the path has the time.
      evidence: evidence.replace(/honeyguide-(probe|missing)-\w+/, 'honeyguide-$1'),
      unmeasured,
    })),
  };
}

const PRODUCT = `<html lang="en"><head><title>Trail Boot</title><meta name="description" content="A boot."></head>
<body><main><h1>Trail Boot</h1><p>${'A durable boot with honest materials, described at length. '.repeat(20)}</p>
<img src="/boot.jpg" alt="The trail boot"></main></body></html>`;

const ROUTES: Routes = {
  ...GOOD_ROUTES,
  '/products/trail-boot': { headers: { 'content-type': 'text/html' }, chunks: [PRODUCT] },
};

describe('scanOrigin + scanPage', () => {
  it('composes into exactly what checkReadiness reports for the homepage', async () => {
    const options = { resolveDns: stubResolver({}), uaProbes: false };
    const direct = await checkReadiness('https://store.example', {
      ...options,
      fetch: routedFetch(ROUTES).fetch,
    });
    const origin = await scanOrigin('https://store.example', {
      ...options,
      fetch: routedFetch(ROUTES).fetch,
    });
    const composed = await scanPage('https://store.example', origin, {
      ...options,
      fetch: routedFetch(ROUTES).fetch,
    });

    assert.deepEqual(verdicts(composed), verdicts(direct));
    assert.equal(composed.page, undefined, 'the homepage report carries no page field');
  });

  it('scans a second page for one request, reusing the origin material', async () => {
    const originFetch = routedFetch(ROUTES);
    const origin = await scanOrigin('https://store.example', {
      fetch: originFetch.fetch,
      resolveDns: stubResolver({}),
      uaProbes: false,
    });
    assert.ok(origin.coverage.requestsMade > 20, `origin made ${origin.coverage.requestsMade}`);

    const pageFetch = routedFetch(ROUTES);
    const report = await scanPage('https://store.example/products/trail-boot', origin, {
      fetch: pageFetch.fetch,
      resolveDns: stubResolver({}),
    });

    const fetched = pageFetch.requests.map((request) => new URL(request.url).pathname);
    assert.deepEqual(
      fetched.filter((path) => !path.startsWith('/api/')),
      ['/products/trail-boot'],
      `a page scan fetched ${JSON.stringify(fetched)}`,
    );
    assert.equal(report.page, 'https://store.example/products/trail-boot');
    assert.equal(report.site, 'https://store.example');
    // Page-level checks read THIS page...
    const byId = new Map(report.checks.map((check) => [check.id, check]));
    assert.match(byId.get('document-metadata')?.evidence ?? '', /Trail Boot|identity signals/);
    assert.equal(
      byId.get('img-alt-coverage')?.status,
      'pass',
      byId.get('img-alt-coverage')?.evidence,
    );
    // ...and origin-level checks are the origin's, not re-measured.
    assert.equal(byId.get('ai-crawler-access')?.status, 'pass');
    assert.equal(byId.get('llms-txt')?.status, 'pass');
    // Coverage counts the origin's requests, so the number is not a lie about cost.
    assert.ok(report.coverage.requestsMade >= origin.coverage.requestsMade + 1);
  });

  it('refuses a page on another origin', async () => {
    const origin = await scanOrigin('https://store.example', {
      fetch: routedFetch(ROUTES).fetch,
      resolveDns: stubResolver({}),
      uaProbes: false,
    });
    await assert.rejects(
      () =>
        scanPage('https://other.example/page', origin, {
          fetch: routedFetch(ROUTES).fetch,
          resolveDns: stubResolver({}),
        }),
      InvalidArgumentError,
    );
  });

  it("keeps the origin scan's probe settings for every page", async () => {
    // `uaProbes` and `probe` produce origin-level material; a page scan that
    // asked for something different would be reporting on data that does not
    // exist. The origin's choice wins and the report says it was off.
    const origin = await scanOrigin('https://store.example', {
      fetch: routedFetch(ROUTES).fetch,
      resolveDns: stubResolver({}),
      uaProbes: false,
    });
    const report = await scanPage('https://store.example/products/trail-boot', origin, {
      fetch: routedFetch(ROUTES).fetch,
      resolveDns: stubResolver({}),
      uaProbes: true,
    });
    assert.equal(report.checks.find((check) => check.id === 'agent-ua-reachability')?.status, 'na');
  });
});

describe('fewer, smaller requests', () => {
  it('fetches /about-us only when /about does not answer', async () => {
    const withAbout = routedFetch({ ...GOOD_ROUTES });
    await checkReadiness('https://store.example', {
      fetch: withAbout.fetch,
      resolveDns: stubResolver({}),
      uaProbes: false,
    });
    const paths = withAbout.requests.map((request) => new URL(request.url).pathname);
    assert.ok(paths.includes('/about'), 'the primary is always fetched');
    for (const variant of ['/about-us', '/contact-us']) {
      assert.ok(!paths.includes(variant), `${variant} was fetched although its primary answered`);
    }
    // The fixture publishes /privacy-policy and no /privacy, so that variant IS needed.
    assert.ok(paths.includes('/privacy-policy'), 'the variant is fetched when the primary fails');

    const noAbout: Routes = { ...GOOD_ROUTES };
    delete (noAbout as Record<string, unknown>)['/about'];
    const aboutRoute = GOOD_ROUTES['/about'];
    assert.ok(aboutRoute !== undefined, 'the fixture has an /about route');
    const fallback = routedFetch({ ...noAbout, '/about-us': aboutRoute });
    const report = await checkReadiness('https://store.example', {
      fetch: fallback.fetch,
      resolveDns: stubResolver({}),
      uaProbes: false,
    });
    const fallbackPaths = fallback.requests.map((request) => new URL(request.url).pathname);
    assert.ok(fallbackPaths.includes('/about-us'), 'the variant is fetched when the primary fails');
    assert.equal(report.checks.find((check) => check.id === 'trust-pages')?.status, 'pass');
  });

  it('reads only enough of a user-agent probe to recognise a challenge page', async () => {
    const big = `<html><body><main>${'<p>Lots of homepage copy here.</p>'.repeat(20_000)}</main></body></html>`;
    const routes: Routes = {
      ...GOOD_ROUTES,
      '/': { headers: { 'content-type': 'text/html' }, chunks: [big] },
    };
    const recorded = routedFetch(routes);
    const report = await checkReadiness('https://store.example', {
      fetch: recorded.fetch,
      resolveDns: stubResolver({}),
      uaProbes: true,
    });
    assert.equal(
      report.checks.find((check) => check.id === 'agent-ua-reachability')?.status,
      'pass',
    );
    // The baseline homepage is read in full (it is the page under test); the
    // three probe fetches of the same page are not. The budget shows it.
    assert.ok(
      report.coverage.bytesRead < big.length * 2,
      `probes read the whole homepage three times: ${report.coverage.bytesRead} bytes`,
    );
  });

  it('does not read a failed response in full', async () => {
    const fat404 = `<html><body>${'<p>Not found, but with a very large page about it.</p>'.repeat(20_000)}</body></html>`;
    const routes: Routes = {
      '/': { headers: { 'content-type': 'text/html' }, chunks: [RICH_HOME] },
      '/llms.txt': { status: 404, headers: { 'content-type': 'text/html' }, chunks: [fat404] },
    };
    const report = await checkReadiness('https://store.example', {
      fetch: routedFetch(routes).fetch,
      resolveDns: stubResolver({}),
      uaProbes: false,
    });
    assert.equal(report.checks.find((check) => check.id === 'llms-txt')?.status, 'fail');
    assert.ok(
      report.coverage.bytesRead < fat404.length,
      `read ${report.coverage.bytesRead} bytes; the 404 body is ${fat404.length}`,
    );
  });
});
