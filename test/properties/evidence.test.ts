/**
 * Properties every check's evidence string must hold, over a battery of sites.
 *
 * Evidence is the part of the report a user acts on, and it kept being wrong in
 * ways nobody thought to look for: `fail | HTTP 200` describing the opposite of
 * the finding, twice, twenty lines apart; `≈ 0K tokens` for any page under two
 * thousand characters; a raw `{{expected}}` placeholder shipped to a reader;
 * `/pricing page with real content` about a page the same report flagged as a
 * soft 404. Each was found and fixed individually, in four different passes.
 *
 * These assert the properties instead, across every check and every site shape
 * at once, so the next instance fails without anyone reading the evidence.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import { PROBE_USER_AGENTS, checkReadiness } from '../../src/readiness/index.js';
import type { ReadinessCheck, ReadinessReport } from '../../src/readiness/types.js';
import { honeyguideError } from '../support/errors.js';
import { APP_SHELL, GOOD_ROUTES, MINIMAL_HOME, RICH_HOME } from '../support/fixtures.js';
import { stubResolver } from '../support/net.js';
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
  const everything = (async () =>
    new Response(body, {
      status: 200,
      headers: { 'content-type': 'text/html' },
    })) as unknown as typeof fetch;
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
 * The homepage answers; everything else fails at the transport.
 *
 * This shape was missing, and its absence hid two defects at once: five checks
 * rendered the "no response received" sentinel as `HTTP 0`, and an origin the
 * circuit breaker abandoned was graded as a measured absence — a 37-check
 * report built from seven requests with `unmeasured: 0`. A property test whose every
 * site answers every request cannot see either.
 */
/**
 * The paths that fail at the transport. Everything else answers honestly.
 *
 * Deliberately a small set: a scan that mostly did not happen is refused
 * outright by `assertEnoughMeasured`, and the property under test here is
 * about the checks that DID run alongside the ones that could not, so the
 * failure has to be partial.
 */
const UNREACHABLE_PATHS: ReadonlySet<string> = new Set([
  '/llms.txt',
  '/AGENTS.md',
  '/.well-known/agent-card.json',
  '/.well-known/agents.json',
]);

async function scanWithUnreachablePaths(home: string): Promise<ReadinessReport> {
  const failing = (async (url: string) => {
    const path = new URL(url).pathname;
    if (path === '/') {
      return new Response(home, { status: 200, headers: { 'content-type': 'text/html' } });
    }
    if (UNREACHABLE_PATHS.has(path)) {
      // Nothing is sent to the target at all.
      throw Object.assign(new Error('ECONNRESET'), { code: 'ECONNRESET' });
    }
    return new Response('not found', { status: 404 });
  }) as unknown as typeof fetch;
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
      // Every whole-scan property test passed `uaProbes: false`, so the heaviest core
      // check -- weight 7, one clause of the readable floor -- was never
      // exercised end to end, and a defect that made it report "all AI agent
      // user-agents blocked" from probes that were never sent went unseen.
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
 * Substrings that mean something leaked into a user-facing string.
 *
 * `undefined`, `null` and `NaN` are the shape of an unvalidated value reaching
 * the reader; `{{` is an unfilled message placeholder; `≈ 0K` was a real
 * rounding bug that asserted a page contained approximately nothing.
 */
const LEAKED: readonly { readonly needle: string; readonly why: string }[] = [
  { needle: '{{', why: 'an unfilled template placeholder' },
  { needle: 'undefined', why: 'an undefined value' },
  { needle: 'NaN', why: 'a NaN' },
  { needle: 'null', why: 'a null' },
  { needle: '≈ 0K', why: 'a size rounded down to nothing' },
  { needle: '[object Object]', why: 'an object stringified by accident' },
  // `status` is 0 when no HTTP response was received at all. Writing it as a
  // status produces `no llms.txt (HTTP 0)`, a sentence that reads like a
  // server reply and names a code that does not exist.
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
 * A status code on its own is not evidence.
 *
 * `fail | HTTP 200` was shipped twice: the check was right and the sentence
 * described the opposite of the finding. Evidence that mentions a status has to
 * say what the status MEANT.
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

/** An unmeasured check has to say it was not measured, never pass judgement. */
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
    // "Never sent" is the specific thing: a spent request budget, an origin the
    // circuit breaker abandoned, a destination the policy refused. Two guard
    // mechanisms each enumerated those kinds by hand and both forgot
    // `circuit-open`, so a report built from seven requests asserted the
    // absence of llms.txt, AGENTS.md, the sitemap and the trust pages with
    // `unmeasured: 0` and no warning.
    //
    // A transport failure is NOT in that set, on purpose: the request went out
    // and the target really did fail to answer, which is a fact about it.
    const report = await scanWith(GOOD_ROUTES, { maxRequests: 25 });

    const unmeasured = report.checks.filter((check) => check.unmeasured === true);
    assert.ok(unmeasured.length > 0, 'a 25-request budget should starve some checks');
    for (const check of unmeasured) {
      assert.equal(check.status, 'na', `${check.id} is unmeasured but reports ${check.status}`);
      assert.match(check.evidence, /not measured/i, check.id);
    }

    // The checks that needed no further request are still measured, or the
    // assertion above would be satisfied by giving up on everything. Looked up
    // through `requireCheck`, which throws on an unknown id: the previous
    // version named `html-lang`, which is not a check, so
    // `undefined?.unmeasured === undefined` made the guard vacuous.
    for (const id of ['document-metadata', 'server-rendered-content', 'heading-hierarchy']) {
      assert.notEqual(requireCheck(report, id).unmeasured, true, id);
    }
    assert.ok(report.coverage.unmeasured < report.coverage.checks);
  });

  it('refuses to put a number on a scan that mostly did not happen', async () => {
    // Both meanings of `na` were excluded from the denominator, so a scan that
    // answered one request of forty-three rescaled four surviving checks to a
    // perfect extended bucket and reported `91.8, agent-ready` — higher than
    // the 69.8 the same homepage scores when fully measured. Coverage falling
    // made the score go up.
    let served = 0;
    const diesEarly = (async () => {
      served += 1;
      if (served === 1) {
        return new Response(RICH_HOME, { status: 200, headers: { 'content-type': 'text/html' } });
      }
      throw Object.assign(new Error('ECONNRESET'), { code: 'ECONNRESET' });
    }) as unknown as typeof fetch;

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
    // The scanner refuses the user-agent probes when the request budget is
    // spent. A probe that was never sent says nothing about the site, so the
    // check must not report the user agents as blocked.
    const home = `<html lang="en"><head><title>S</title>
      <meta name="description" content="d"></head><body><main><h1>S</h1>
      <p>${'Copy. '.repeat(40)}</p></main></body></html>`;

    for (const maxRequests of [12, 18, 20, 25, 250]) {
      let probesSent = 0;
      const counting = (async (url: string, init: RequestInit) => {
        const headers = (init.headers ?? {}) as Record<string, string>;
        const agent = headers['user-agent'] ?? '';
        if (PROBE_USER_AGENTS.some(([name]) => agent.includes(name))) probesSent += 1;
        return new URL(url).pathname === '/'
          ? new Response(home, { status: 200, headers: { 'content-type': 'text/html' } })
          : new Response('not found', { status: 404 });
      }) as unknown as typeof fetch;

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
    // `home.ok` is any 2xx, and two branches wrote a literal `HTTP 200`, so a
    // 203 or 206 homepage was described with a status it never sent.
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
      const errorJson = (async (url: string) =>
        new URL(url).pathname === '/'
          ? new Response(home, { status: 200, headers: { 'content-type': 'text/html' } })
          : new Response(body, {
              status: 404,
              headers: { 'content-type': 'application/json' },
            })) as unknown as typeof fetch;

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
    // A catch-all was credited with "/pricing page with real content" and
    // "/cart renders server-side" in the same report that flagged its soft 404
    // and refused to credit its about page. The property is not "these checks
    // must fail" -- `pricing-discoverable` can legitimately pass on Offer
    // schema in the homepage markup -- it is that no check may cite a page
    // that is only the fallback as evidence that the page exists.
    const report = await scanCatchAll(RICH_HOME);
    const byId = new Map(report.checks.map((check) => [check.id, check]));
    assert.equal(byId.get('agent-friendly-404')?.status, 'fail', 'the soft 404 must be detected');

    const mustNotClaim: readonly [string, RegExp][] = [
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
