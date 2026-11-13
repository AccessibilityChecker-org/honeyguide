/**
 * A site that blocks the scanner gets no score: the block page is not the site.
 *
 * The header and body shapes of the vendor fixtures come from captured responses.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import { TargetBlockedError, TargetUnreachableError } from '../../src/index.js';
import { checkReadiness, scanOrigin, scanPage } from '../../src/readiness/index.js';
import type { ReadinessOptions, ReadinessReport } from '../../src/readiness/index.js';
import { stubResolver } from '../support/net.js';
import type { StubResponseSpec } from '../support/net.js';
import { GOOD_ROUTES, RICH_HOME } from '../support/fixtures.js';
import { routedFetch, scanRoutes } from '../support/readiness.js';

const SITE = 'https://store.example';

/** Scan a site whose homepage is `home`, and return the error and the requests. */
async function scanBlocked(
  home: StubResponseSpec,
  probe = false,
): Promise<{ error: unknown; paths: string[] }> {
  const { fetch: routed, requests } = routedFetch({ ...GOOD_ROUTES, '/': home });
  const error = await checkReadiness(SITE, {
    fetch: routed,
    resolveDns: stubResolver({}),
    probe,
  }).then(
    (report) => assert.fail(`the scan gave a score of ${report.score}`),
    (thrown: unknown) => thrown,
  );
  return { error, paths: requests.map((request) => new URL(request.url).pathname) };
}

function assertBlocked(error: unknown): asserts error is TargetBlockedError {
  assert.ok(error instanceof TargetBlockedError, String(error));
  assert.equal(error.code, 'TARGET_BLOCKED');
  assert.equal(error.name, 'TargetBlockedError');
  assert.match(error.message, /^could not scan https:\/\/store\.example: /);
}

const ACCESS_DENIED =
  '<HTML><HEAD><TITLE>Access Denied</TITLE></HEAD><BODY><H1>Access Denied</H1></BODY></HTML>';

/** The shape of a captured HTTP 429 response of HUMAN Security: the captcha page, cut short. */
const PX_CAPTCHA =
  '<!DOCTYPE html><html lang="en"><head><meta name="description" content="px-captcha">' +
  '<title>Access to this page has been denied</title></head><body><script>' +
  "window._pxAppId = 'PX00000000';</script></body></html>";

describe('blocked: a homepage that answers HTTP 403', () => {
  it('gives no score, names the status, and requests no other path', async () => {
    const { error, paths } = await scanBlocked({ status: 403, chunks: [ACCESS_DENIED] });
    assertBlocked(error);
    assert.equal(error.access, 'forbidden');
    assert.equal(error.status, 403);
    assert.equal(error.vendor, null);
    assert.equal(
      error.message,
      'could not scan https://store.example: the site answered the scanner with HTTP 403. ' +
        'A score needs a page that the scanner can read.',
    );
    assert.deepEqual(paths, ['/']);
  });

  it('requests no other path when the MCP probe is on', async () => {
    const { error, paths } = await scanBlocked({ status: 403, chunks: [ACCESS_DENIED] }, true);
    assertBlocked(error);
    assert.deepEqual(paths, ['/']);
  });

  it('treats HTTP 401 the same way', async () => {
    const { error } = await scanBlocked({ status: 401, chunks: ['sign in'] });
    assertBlocked(error);
    assert.equal(error.access, 'forbidden');
    assert.equal(error.status, 401);
  });

  it('stops scanOrigin too, because the origin scan has nothing to reuse', async () => {
    const { fetch: routed } = routedFetch({ ...GOOD_ROUTES, '/': { status: 403, chunks: [] } });
    await assert.rejects(
      scanOrigin(SITE, { fetch: routed, resolveDns: stubResolver({}) }),
      TargetBlockedError,
    );
  });

  it('still scores a homepage that answers HTTP 404, which is a fact about the site', async () => {
    const report = await scanRoutes(SITE, {
      ...GOOD_ROUTES,
      '/': { status: 404, chunks: ['not found'] },
    });
    assert.equal(report.access, 'ok');
  });
});

describe('blocked: a challenge page', () => {
  const CLOUDFLARE_CHALLENGE =
    '<!DOCTYPE html><html lang="en-US"><head><title>Just a moment...</title></head><body>' +
    '<noscript>Enable JavaScript and cookies to continue</noscript>' +
    "<script>(function(){window._cf_chl_opt = {cH: 'x'};})();</script></body></html>";

  it('gives no score for a challenge page with HTTP 200, and requests no other path', async () => {
    const { error, paths } = await scanBlocked({
      headers: { 'content-type': 'text/html' },
      chunks: [CLOUDFLARE_CHALLENGE],
    });
    assertBlocked(error);
    assert.equal(error.access, 'challenged');
    assert.equal(error.status, 200);
    assert.equal(error.vendor, 'Cloudflare');
    assert.match(error.message, /bot challenge/);
    assert.match(error.message, /Cloudflare/);
    assert.deepEqual(paths, ['/']);
  });

  it('reads the Cloudflare challenge header when the body has no known text', async () => {
    const { error } = await scanBlocked({
      status: 403,
      headers: { 'cf-mitigated': 'challenge', server: 'cloudflare' },
      chunks: ['<html><body>Security check</body></html>'],
    });
    assertBlocked(error);
    assert.equal(error.access, 'challenged');
    assert.equal(error.vendor, 'Cloudflare');
  });

  it('reads the AWS WAF challenge header on HTTP 202 with an empty body', async () => {
    const { error } = await scanBlocked({
      status: 202,
      headers: { 'x-amzn-waf-action': 'challenge', 'content-type': 'text/html' },
      chunks: [],
    });
    assertBlocked(error);
    assert.equal(error.access, 'challenged');
    assert.equal(error.status, 202);
    assert.equal(error.vendor, 'AWS WAF');
  });

  it('reads the AWS WAF challenge page when the header is absent', async () => {
    const { error } = await scanBlocked({
      status: 202,
      headers: { 'content-type': 'text/html' },
      chunks: [
        '<html><head><script src="/__challenge_x/challenge.js"></script><script>' +
          'AwsWafIntegration.saveReferrer();AwsWafIntegration.checkForceRefresh();' +
          '</script></head><body><noscript>verify that you are not a robot</noscript></body></html>',
      ],
    });
    assertBlocked(error);
    assert.equal(error.access, 'challenged');
    assert.equal(error.vendor, 'AWS WAF');
  });
});

describe('blocked: the vendor, when the response names it', () => {
  const cases: readonly { vendor: string; access: string; home: StubResponseSpec }[] = [
    {
      vendor: 'DataDome',
      access: 'challenged',
      home: {
        status: 403,
        headers: { 'x-datadome': 'protected', 'x-dd-b': '3', 'set-cookie': 'datadome=abc; Path=/' },
        chunks: [
          '<html><body><p id="cmsg">Please enable JS and disable any ad blocker</p>' +
            '<script src="https://ct.captcha-delivery.com/i.js"></script></body></html>',
        ],
      },
    },
    {
      vendor: 'DataDome',
      access: 'forbidden',
      home: { status: 403, headers: { 'x-dd-b': '2' }, chunks: ['blocked'] },
    },
    {
      vendor: 'DataDome',
      access: 'forbidden',
      home: { status: 403, headers: { 'set-cookie': 'datadome=abc; Path=/' }, chunks: ['no'] },
    },
    {
      vendor: 'HUMAN Security',
      access: 'challenged',
      home: {
        status: 403,
        headers: { 'x-px-blocked': '1' },
        chunks: ['<html><head><meta name="description" content="px-captcha"></head></html>'],
      },
    },
    {
      vendor: 'HUMAN Security',
      access: 'forbidden',
      home: { status: 403, headers: { 'x-px-blocked': '1' }, chunks: ['denied'] },
    },
    {
      vendor: 'HUMAN Security',
      access: 'forbidden',
      home: { status: 403, headers: { 'set-cookie': '_pxhd=abc; path=/' }, chunks: ['denied'] },
    },
    {
      vendor: 'Akamai',
      access: 'forbidden',
      home: { status: 403, headers: { server: 'AkamaiGHost' }, chunks: [ACCESS_DENIED] },
    },
    {
      vendor: 'Cloudflare',
      access: 'forbidden',
      home: {
        status: 403,
        headers: { server: 'cloudflare' },
        chunks: [
          '<html><head><title>Attention Required! | Cloudflare</title></head><body>' +
            '<div id="cf-error-details"><h1>Sorry, you have been blocked</h1></div></body></html>',
        ],
      },
    },
  ];

  for (const { vendor, access, home } of cases) {
    const marks = [...Object.keys(home.headers ?? {}), (home.chunks?.[0] ?? '').slice(0, 24)];
    it(`${vendor}, ${access}: ${marks.join(', ')}`, async () => {
      const { error } = await scanBlocked(home);
      assertBlocked(error);
      assert.equal(error.vendor, vendor);
      assert.equal(error.access, access);
      assert.match(error.message, new RegExp(vendor));
    });
  }

  it('names no vendor for HTTP 403 behind a CDN that also serves normal pages', async () => {
    const { error } = await scanBlocked({
      status: 403,
      headers: { server: 'cloudflare', 'set-cookie': '__cf_bm=abc; path=/' },
      chunks: ['Forbidden'],
    });
    assertBlocked(error);
    assert.equal(error.vendor, null);
  });
});

describe('blocked: a normal site is not blocked', () => {
  const html = { 'content-type': 'text/html' };

  it('reports access "ok" for a normal scan', async () => {
    const report = await scanRoutes(SITE, GOOD_ROUTES);
    assert.equal(report.access, 'ok');
  });

  it('ignores the cookies and headers that bot protection puts on a normal page', async () => {
    const report = await scanRoutes(SITE, {
      ...GOOD_ROUTES,
      '/': {
        headers: {
          ...html,
          server: 'AkamaiGHost',
          'x-datadome': 'protected',
          'x-dd-b': '1',
          'x-px-blocked': '0',
          'set-cookie': 'datadome=abc; Path=/',
        },
        chunks: [RICH_HOME],
      },
    });
    assert.equal(report.access, 'ok');
  });

  it('ignores a challenge word in a page that has real content', async () => {
    const article =
      `<html lang="en"><head><title>How a challenge page works</title></head><body><main>` +
      `<h1>How a challenge page works</h1><p>The page says "Just a moment..." and sets ` +
      `<code>window._cf_chl_opt</code>. ${'Real copy about bot protection. '.repeat(60)}</p>` +
      `</main></body></html>`;
    const report = await scanRoutes(SITE, {
      ...GOOD_ROUTES,
      '/': { headers: html, chunks: [article] },
    });
    assert.equal(report.access, 'ok');
    const front = report.checks.find((check) => check.id === 'http-accessibility');
    assert.equal(front?.status, 'pass', front?.evidence);
  });

  it('ignores a challenge header value that is not a challenge', async () => {
    const report = await scanRoutes(SITE, {
      ...GOOD_ROUTES,
      '/': { headers: { ...html, 'cf-mitigated': 'none' }, chunks: [RICH_HOME] },
    });
    assert.equal(report.access, 'ok');
  });
});

describe('blocked: one page of a site that answers', () => {
  const routes = {
    ...GOOD_ROUTES,
    '/account': { status: 403, headers: { server: 'AkamaiGHost' }, chunks: [ACCESS_DENIED] },
    '/checkout': { status: 403, headers: { 'cf-mitigated': 'challenge' }, chunks: ['wait'] },
    '/basket': { status: 429, headers: { 'retry-after': '0' }, chunks: [PX_CAPTCHA] },
    '/busy': { status: 429, headers: { 'retry-after': '0' }, chunks: ['slow down'] },
    '/about': GOOD_ROUTES['/'] ?? {},
  };

  async function scanOne(path: string, originOptions: ReadinessOptions = {}): Promise<unknown> {
    const options = { fetch: routedFetch(routes).fetch, resolveDns: stubResolver({}) };
    const origin = await scanOrigin(SITE, { ...options, ...originOptions });
    return scanPage(`${SITE}${path}`, origin, options).catch((thrown: unknown) => thrown);
  }

  it('gives no score for a page that answers HTTP 403, and names the page', async () => {
    const error = await scanOne('/account');
    assert.ok(error instanceof TargetBlockedError, JSON.stringify(error));
    assert.equal(error.access, 'forbidden');
    assert.equal(error.status, 403);
    assert.equal(error.vendor, 'Akamai');
    assert.equal(
      error.message,
      'could not scan https://store.example/account: the site answered the scanner with ' +
        'HTTP 403 (Akamai). A score needs a page that the scanner can read.',
    );
    assert.deepEqual(error.details, { origin: SITE, page: `${SITE}/account` });
  });

  it('gives no score for a page that answers with a challenge', async () => {
    const error = await scanOne('/checkout');
    assert.ok(error instanceof TargetBlockedError, JSON.stringify(error));
    assert.equal(error.access, 'challenged');
    assert.equal(error.vendor, 'Cloudflare');
  });

  it('reports the block, not the shortfall, when the origin scan measured little', async () => {
    const error = await scanOne('/account', { maxRequests: 3 });
    assert.ok(error instanceof TargetBlockedError, String(error));
    assert.equal(error.status, 403);
  });

  it('reads a captcha page with HTTP 429 as a challenge', async () => {
    const error = await scanOne('/basket');
    assert.ok(error instanceof TargetBlockedError, String(error));
    assert.equal(error.access, 'challenged');
    assert.equal(error.status, 429);
    assert.equal(error.vendor, 'HUMAN Security');
  });

  it('reads HTTP 429 with no challenge mark as a rate limit', async () => {
    const error = await scanOne('/busy');
    assert.ok(error instanceof TargetUnreachableError, String(error));
    assert.equal(error.details['kind'], 'rate-limited');
  });

  it('scores a page that answers, with no warning', async () => {
    const report = await scanOne('/about');
    assert.ok(!(report instanceof Error), String(report));
    assert.equal((report as ReadinessReport).access, 'ok');
    assert.deepEqual((report as ReadinessReport).warnings, []);
  });
});

describe('blocked: a homepage that never answers', () => {
  it('says that the site does not answer automated requests, not "check the domain"', async () => {
    const silent = (async (_url: string, init: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => {
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        });
      })) as unknown as typeof fetch;
    const error = await checkReadiness(SITE, {
      fetch: silent,
      resolveDns: stubResolver({}),
      timeoutMs: 1_000,
      deadlineMs: 5_000,
    }).then(
      (report) => assert.fail(`the scan gave a score of ${report.score}`),
      (thrown: unknown) => thrown,
    );
    assert.ok(error instanceof TargetUnreachableError, String(error));
    assert.equal(error.details['access'], 'unreachable');
    assert.equal(error.details['kind'], 'timeout');
    assert.match(
      error.message,
      /^could not scan https:\/\/store\.example: the site does not answer automated requests/,
    );
    assert.doesNotMatch(error.message, /check the domain/);
  });

  it('reads a captcha page with HTTP 429 as a block, and requests no other path', async () => {
    const { error, paths } = await scanBlocked({
      status: 429,
      headers: { server: 'cloudflare', 'set-cookie': '_pxhd=abc; path=/', 'retry-after': '0' },
      chunks: [PX_CAPTCHA],
    });
    assertBlocked(error);
    assert.equal(error.access, 'challenged');
    assert.equal(error.status, 429);
    assert.equal(error.vendor, 'HUMAN Security');
    assert.deepEqual([...new Set(paths)], ['/']);
  });

  it('tells the user to scan again later when the homepage stays rate limited', async () => {
    const { error } = await scanBlocked({ status: 429, headers: { 'retry-after': '0' } });
    assert.ok(error instanceof TargetUnreachableError, String(error));
    assert.equal(error.details['access'], 'unreachable');
    assert.match(error.message, /^could not scan https:\/\/store\.example: .*Scan again later\.$/);
  });
});
