/**
 * The properties that the evidence string of each check must have, over a set of sites.
 *
 * A user acts on the evidence. It must not say the opposite of the finding (`fail | HTTP 200`),
 * round to nothing (`≈ 0K tokens`), show a raw `{{expected}}` placeholder, or cite a page that the
 * same report calls a soft 404. These tests assert the properties for each check and each site
 * shape.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import { PROBE_USER_AGENTS, checkReadiness } from '../../src/readiness/index.js';
import type { CheckId, ReadinessCheck, ReadinessReport } from '../../src/readiness/types.js';
import { honeyguideError } from '../support/errors.js';
import { APP_SHELL, GOOD_ROUTES, MINIMAL_HOME, RICH_HOME } from '../support/fixtures.js';
import { fetchWith, stubResolver } from '../support/net.js';
import { requireCheck, routedFetch } from '../support/readiness.js';
import type { Routes } from '../support/readiness.js';

async function scanWith(
  routes: Routes,
  options: { readonly maxRequests?: number; readonly uaProbes?: boolean } = {},
): Promise<ReadinessReport> {
  return checkReadiness('https://sweep.example', {
    fetch: routedFetch(routes).fetch,
    resolveDns: stubResolver({}),
    uaProbes: options.uaProbes ?? false,
    ...(options.maxRequests === undefined ? {} : { maxRequests: options.maxRequests }),
  });
}

/** Every path answers 200 with the same body: the catch-all shape. */
async function scanCatchAll(body: string): Promise<ReadinessReport> {
  const everything = fetchWith(
    async () =>
      new Response(body, {
        status: 200,
        headers: { 'content-type': 'text/html' },
      }),
  );
  return checkReadiness('https://catchall.example', {
    fetch: everything,
    resolveDns: stubResolver({}),
    uaProbes: false,
  });
}

/** Nothing exists but the homepage. */
function loneHomepage(home: string): Routes {
  return { '/': { headers: { 'content-type': 'text/html' }, chunks: [home] } };
}

/**
 * The homepage answers, and each other request fails at the transport.
 *
 * In this shape, a check must not show the "no response" value as `HTTP 0`, and an origin that the
 * circuit breaker abandoned must not count as a measured absence. A test in which each site answers
 * each request cannot see these faults.
 */
/**
 * The paths that fail at the transport. Each other path answers.
 *
 * A small set: `assertEnoughMeasured` rejects a scan that measured too little, and this property is
 * about the checks that ran next to the checks that could not run.
 */
const UNREACHABLE_PATHS: ReadonlySet<string> = new Set([
  '/llms.txt',
  '/AGENTS.md',
  '/.well-known/agent-card.json',
  '/.well-known/agents.json',
]);

async function scanWithUnreachablePaths(home: string): Promise<ReadinessReport> {
  const failing = fetchWith(async (url: string) => {
    const path = new URL(url).pathname;
    if (path === '/') {
      return new Response(home, { status: 200, headers: { 'content-type': 'text/html' } });
    }
    if (UNREACHABLE_PATHS.has(path)) {
      // The request never reaches the target.
      throw Object.assign(new Error('ECONNRESET'), { code: 'ECONNRESET' });
    }
    return new Response('not found', { status: 404 });
  });
  return checkReadiness('https://flaky.example', {
    fetch: failing,
    resolveDns: stubResolver({}),
    uaProbes: false,
  });
}

const SITES: readonly { readonly what: string; readonly report: () => Promise<ReadinessReport> }[] =
  [
    { what: 'a well-built store', report: async () => scanWith(GOOD_ROUTES) },
    {
      // With the user-agent probes on: the heaviest core check (weight 7, one clause of the
      // readable floor) must run from start to end in a full-scan property test.
      what: 'a well-built store, with the user-agent probes on',
      report: async () => scanWith(GOOD_ROUTES, { uaProbes: true }),
    },
    {
      what: 'a store whose probes are starved by the request budget',
      report: async () => scanWith(GOOD_ROUTES, { uaProbes: true, maxRequests: 25 }),
    },
    {
      what: 'a rich homepage and nothing else',
      report: async () => scanWith(loneHomepage(RICH_HOME)),
    },
    { what: 'a minimal homepage', report: async () => scanWith(loneHomepage(MINIMAL_HOME)) },
    { what: 'a client-rendered app shell', report: async () => scanWith(loneHomepage(APP_SHELL)) },
    { what: 'a catch-all serving its homepage', report: async () => scanCatchAll(RICH_HOME) },
    { what: 'a catch-all serving an app shell', report: async () => scanCatchAll(APP_SHELL) },
    {
      what: 'a homepage whose well-known documents are unreachable',
      report: async () => scanWithUnreachablePaths(RICH_HOME),
    },
    {
      what: 'a homepage with hostile headers',
      report: async () =>
        scanWith({
          '/': {
            headers: {
              'content-type': 'text/html',
              'x-robots-tag': 'googlebot: notranslate',
              'content-security-policy': 'frame-ancestors *',
              'x-frame-options': 'ALLOWALL',
              'referrer-policy': 'nonsense',
            },
            chunks: [RICH_HOME],
          },
        }),
    },
  ];

/**
 * The substrings that show a leak into user-facing text. `undefined`, `null` and `NaN` are values
 * that no code validated, `{{` is a placeholder without a value, and `≈ 0K` says that a page
 * contains almost nothing.
 */
const LEAKED: readonly { readonly needle: string; readonly why: string }[] = [
  { needle: '{{', why: 'an unfilled template placeholder' },
  { needle: 'undefined', why: 'an undefined value' },
  { needle: 'NaN', why: 'a NaN' },
  { needle: 'null', why: 'a null' },
  { needle: '≈ 0K', why: 'a size rounded down to nothing' },
  { needle: '[object Object]', why: 'an object stringified by accident' },
  // `status` is 0 when no HTTP response came. As a status it gives `no llms.txt (HTTP 0)`, which
  // reads as a server reply with a code that does not exist.
  { needle: 'HTTP 0', why: 'the no-response sentinel rendered as a status' },
];

function assertReadable(check: ReadinessCheck, site: string): void {
  const where = `${site}: ${check.id}`;
  assert.ok(check.evidence.length > 0, `${where} has empty evidence`);
  for (const { needle, why } of LEAKED) {
    assert.ok(
      !check.evidence.includes(needle),
      `${where} leaks ${why}: ${JSON.stringify(check.evidence)}`,
    );
  }
  assert.equal(check.evidence, check.evidence.trim(), `${where} evidence is not trimmed`);
  assert.ok(!/\s\s/.test(check.evidence), `${where} evidence has a double space`);
}

/**
 * A status code alone is not evidence. `fail | HTTP 200` describes the opposite of the finding, so
 * evidence that gives a status must say what the status means.
 */
function assertStatusIsExplained(check: ReadinessCheck, site: string): void {
  const bare = /^HTTP \d{3}\.?$/i.test(check.evidence.trim());
  assert.ok(
    !bare,
    `${site}: ${check.id} reports ${check.status} with only a status code: ${JSON.stringify(check.evidence)}`,
  );
  if (/\bHTTP 2\d\d\b/.test(check.evidence) && check.status === 'fail') {
    assert.ok(
      /\bnot\b|\binstead\b|\brather\b|\bno \b|soft|challenge|catch-all|HTML/i.test(check.evidence),
      `${site}: ${check.id} fails while quoting a 2xx and never says why: ${JSON.stringify(check.evidence)}`,
    );
  }
}

/**
 * A check that the scan measured names the URL that the result comes from, so
 * that a site owner can request the same URL and compare.
 */
function assertNamesUrl(check: ReadinessCheck, site: string): void {
  if (check.status === 'na') return;
  assert.match(
    check.evidence,
    /https?:\/\//,
    `${site}: ${check.id} names no URL: ${JSON.stringify(check.evidence)}`,
  );
}

/** An unmeasured check must say that the scan did not measure it, and must give no verdict. */
function assertUnmeasuredIsHonest(check: ReadinessCheck, site: string): void {
  if (check.unmeasured !== true) return;
  assert.equal(
    check.status,
    'na',
    `${site}: ${check.id} is unmeasured but reports ${check.status}`,
  );
  assert.match(
    check.evidence,
    /not measured/i,
    `${site}: ${check.id} is unmeasured and does not say so`,
  );
}

describe('property: evidence strings are readable and honest', () => {
  for (const site of SITES) {
    it(site.what, async () => {
      const report = await site.report();
      assert.equal(report.checks.length, 37, 'every check should be present');
      for (const check of report.checks) {
        assertReadable(check, site.what);
        assertStatusIsExplained(check, site.what);
        assertNamesUrl(check, site.what);
        assertUnmeasuredIsHonest(check, site.what);
      }
      for (const warning of report.warnings) {
        assert.ok(warning.length > 0, `${site.what}: empty warning`);
        for (const { needle, why } of LEAKED) {
          assert.ok(!warning.includes(needle), `${site.what}: warning leaks ${why}: ${warning}`);
        }
      }
    });
  }

  it('marks a check unmeasured when the request it needed was never sent', async () => {
    // "Never sent" means: a spent request budget, an origin that the circuit breaker abandoned, or
    // a destination that the policy refused. A report from seven requests must not assert the
    // absence of llms.txt, AGENTS.md, the sitemap and the trust pages with `unmeasured: 0`.
    //
    // A transport failure is not in that set: the request went out and the target did not answer,
    // which is a fact about the target.
    const report = await scanWith(GOOD_ROUTES, { maxRequests: 25 });

    const unmeasured = report.checks.filter((check) => check.unmeasured === true);
    assert.ok(unmeasured.length > 0, 'a 25-request budget should starve some checks');
    for (const check of unmeasured) {
      assert.equal(check.status, 'na', `${check.id} is unmeasured but reports ${check.status}`);
      assert.match(check.evidence, /not measured/i, check.id);
    }

    // The checks that need no more requests must still be measured, or a scan that measures nothing
    // would satisfy the assertion above. `requireCheck` throws on an unknown id, so a wrong id
    // cannot make this guard pass.
    for (const id of ['document-metadata', 'server-rendered-content', 'heading-hierarchy']) {
      assert.notEqual(requireCheck(report, id).unmeasured, true, id);
    }
    assert.ok(report.coverage.unmeasured < report.coverage.checks);
  });

  it('refuses to put a number on a scan that mostly did not happen', async () => {
    // `na` has two meanings, and only an inapplicable check leaves the denominator. A scan that
    // answers one request of forty-three must not scale four checks to a full extended bucket and
    // report a higher score than the full scan.
    let served = 0;
    const diesEarly = fetchWith(async () => {
      served += 1;
      if (served === 1) {
        return new Response(RICH_HOME, { status: 200, headers: { 'content-type': 'text/html' } });
      }
      throw Object.assign(new Error('ECONNRESET'), { code: 'ECONNRESET' });
    });

    await assert.rejects(
      () =>
        checkReadiness('https://dies.example', {
          fetch: diesEarly,
          resolveDns: stubResolver({}),
          uaProbes: false,
        }),
      honeyguideError('TARGET_UNREACHABLE', { origin: 'https://dies.example' }),
    );
  });

  it('never grades a user-agent probe that was not sent', async () => {
    // The scanner refuses the user-agent probes when the request budget is spent. A probe that the
    // scanner did not send says nothing about the site, so the check must not report the user
    // agents as blocked.
    const home = `<html lang="en"><head><title>S</title>
      <meta name="description" content="d"></head><body><main><h1>S</h1>
      <p>${'Copy. '.repeat(40)}</p></main></body></html>`;

    for (const maxRequests of [12, 18, 20, 25, 250]) {
      let probesSent = 0;
      const counting = fetchWith(async (url: string, init: RequestInit) => {
        const headers = (init.headers ?? {}) as Record<string, string>;
        const agent = headers['user-agent'] ?? '';
        if (PROBE_USER_AGENTS.some(([name]) => agent.includes(name))) probesSent += 1;
        return new URL(url).pathname === '/'
          ? new Response(home, { status: 200, headers: { 'content-type': 'text/html' } })
          : new Response('not found', { status: 404 });
      });

      const outcome = await checkReadiness('https://probes.example', {
        fetch: counting,
        resolveDns: stubResolver({}),
        uaProbes: true,
        maxRequests,
      }).then(
        (report): ReadinessReport | Error => report,
        (error: unknown): ReadinessReport | Error =>
          error instanceof Error ? error : new Error(String(error)),
      );

      // A budget this small can also take the scan below the measurable
      // threshold, which is refused outright. That is a stricter answer than
      // the one under test, so it satisfies the property.
      if (outcome instanceof Error) {
        assert.ok(honeyguideError('BUDGET_EXCEEDED')(outcome));
        continue;
      }
      const check = requireCheck(outcome, 'agent-ua-reachability');

      if (probesSent === 0) {
        assert.equal(
          check.status,
          'na',
          `maxRequests ${maxRequests}: no probe was sent, yet the check reports ` +
            `${check.status}: ${check.evidence}`,
        );
        assert.equal(check.unmeasured, true, `maxRequests ${maxRequests}`);
      } else {
        assert.equal(check.status, 'pass', `maxRequests ${maxRequests}: ${check.evidence}`);
      }
    }
  });

  it('quotes the status the server actually sent', async () => {
    // `home.ok` is each 2xx, so the evidence for a 203 or 206 homepage must give the real status,
    // not `HTTP 200`.
    const home = `<html lang="en"><head><title>S</title></head><body><main><h1>S</h1>
      <p>${'Copy. '.repeat(40)}</p></main></body></html>`;
    for (const status of [200, 203, 206]) {
      const report = await scanWith({
        '/': { status, headers: { 'content-type': 'application/json' }, chunks: [home] },
      });
      const evidence = requireCheck(report, 'http-accessibility').evidence;
      const quoted = /\bHTTP (\d{3})\b/.exec(evidence)?.[1];
      assert.equal(quoted, String(status), `evidence said HTTP ${quoted ?? '?'}: ${evidence}`);
    }
  });

  it('credits no well-known document whose response was not 2xx', async () => {
    // Some frameworks answer an unknown path with a JSON error body, such as
    // `{"name":"NotFoundError",...}`. `name` is a required field in three
    // documents, so only the 2xx test in `parseJsonBody` stops a false pass.
    const home = `<html lang="en"><head><title>S</title>
      <meta name="description" content="d"></head><body><main><h1>S</h1>
      <p>${'Copy. '.repeat(40)}</p></main></body></html>`;

    for (const body of [
      '{"name":"NotFoundError","message":"no such route"}',
      '{"version":"1.0","error":"not found","keys":[]}',
      '{"url":"/","endpoint":"/","name":"error"}',
    ]) {
      const errorJson = fetchWith(async (url: string) =>
        new URL(url).pathname === '/'
          ? new Response(home, { status: 200, headers: { 'content-type': 'text/html' } })
          : new Response(body, {
              status: 404,
              headers: { 'content-type': 'application/json' },
            }),
      );

      const report = await checkReadiness('https://errors.example', {
        fetch: errorJson,
        resolveDns: stubResolver({}),
        uaProbes: false,
      });

      for (const id of ['mcp-discovery', 'a2a-agent-card', 'agents-json', 'commerce-protocol']) {
        const check = requireCheck(report, id);
        assert.notEqual(check.status, 'pass', `${id} on a 404 body: ${check.evidence}`);
      }
      assert.deepEqual(
        report.buckets.emerging.signals.map((signal) => signal.id),
        [],
        `a 404 JSON body earned emerging signals: ${body}`,
      );
    }
  });

  it('cites no fallback page as a real page', async () => {
    // A catch-all site must not get "/pricing page with real content" or "/cart renders
    // server-side" in the report that flags its soft 404. The property is not that these checks
    // fail (`pricing-discoverable` can pass on Offer schema in the homepage markup). The property
    // is that no check cites the fallback page as evidence that a page exists.
    const report = await scanCatchAll(RICH_HOME);
    const byId = new Map(report.checks.map((check) => [check.id, check]));
    assert.equal(byId.get('agent-friendly-404')?.status, 'fail', 'the soft 404 must be detected');

    const mustNotClaim: readonly [CheckId, RegExp][] = [
      ['pricing-discoverable', /\/pricing page with real content/i],
      ['cart-reachable', /renders server-side|chars of content/i],
      ['trust-pages', /verified|all present/i],
      ['agents-md', /AGENTS\.md present/i],
      ['llms-txt', /llms\.txt present/i],
    ];
    for (const [id, forbidden] of mustNotClaim) {
      const check = byId.get(id);
      assert.doesNotMatch(
        check?.evidence ?? '',
        forbidden,
        `${id} cites the fallback page as real: ${check?.evidence ?? 'missing'}`,
      );
    }
  });
});
