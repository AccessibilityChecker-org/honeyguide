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
import { describe, it } from 'vitest';

import { HoneyguideError } from '../../src/errors.js';
import { checkReadiness } from '../../src/readiness/index.js';
import { stubResolver } from '../support/net.js';
import { GOOD_ROUTES, RICH_HOME } from '../support/fixtures.js';
import { honeyguideError } from '../support/errors.js';
import { routedFetch, scanRoutes } from '../support/readiness.js';
import { runOnFakeClock } from '../support/time.js';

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

  it('degrades gracefully instead of collapsing when the budget is small', async () => {
    // A spent budget used to skip EVERY remaining check, including the ones
    // that read only the already-fetched homepage. That made all 37 `na`, and
    // a report in which nothing is measurable scored a healthy site 0 and
    // called it "not agent-ready" — the exact verdict `na` exists to prevent.
    const full = await scanRoutes('https://store.example', GOOD_ROUTES, { uaProbes: false });
    const tight = await scanRoutes('https://store.example', GOOD_ROUTES, {
      maxRequests: 25,
      uaProbes: false,
    });

    assert.ok(tight.coverage.unmeasured > 0, 'a spent budget must leave some checks unmeasured');
    assert.ok(
      tight.coverage.unmeasured < tight.coverage.checks,
      'checks that need no further request must still be measured',
    );
    assert.ok(
      tight.score > full.score - 15,
      `a tight budget must not invent failures: ${tight.score} vs ${full.score}`,
    );
    assert.notEqual(tight.tier, 'not-ready');
  });

  it('never turns a refused request into a site failure', async () => {
    // A refusal comes back as a FAILED RESPONSE rather than an exception, so a
    // check reading it cannot tell "this site publishes no llms.txt" from "we
    // never asked" — and would report the site as broken for the scanner's own
    // frugality.
    //
    // The budget is small enough to starve many checks and large enough that
    // the scan is still scorable: below two thirds of the applicable weight,
    // `checkReadiness` refuses to report a number at all, which the test below
    // covers.
    const report = await scanRoutes('https://store.example', GOOD_ROUTES, {
      maxRequests: 12,
      uaProbes: false,
    });
    assert.equal(report.coverage.requestsMade, 12);
    assert.ok(report.coverage.unmeasured > 0, 'a 12-request budget should starve some checks');

    const measured = report.checks.filter((check) => check.status !== 'na');
    assert.ok(measured.length > 0, 'the homepage was fetched, so it must still be measurable');
    for (const check of measured) {
      assert.notEqual(check.unmeasured, true);
    }

    // The full-budget scan is the control: no check may go from pass to fail
    // just because the scan stopped asking.
    const full = await scanRoutes('https://store.example', GOOD_ROUTES, { uaProbes: false });
    const fullById = new Map(full.checks.map((check) => [check.id, check.status]));
    for (const check of measured) {
      assert.equal(
        check.status,
        fullById.get(check.id),
        `${check.id} changed verdict because requests were refused`,
      );
    }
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

  it('maxTotalBytes bounds what the scan reads, at a limit the scan reaches', async () => {
    // A cap the workload never approaches proves nothing, so every page is big
    // enough that the budget is genuinely spent part-way through the scan.
    const limit = 65_536;
    const page = (label: string): string =>
      `<html lang="en"><head><title>${label}</title></head><body><main><h1>${label}</h1>` +
      `<p>${'Real server-rendered copy. '.repeat(400)}</p></main></body></html>`;
    const routes = {
      ...GOOD_ROUTES,
      '/': { headers: { 'content-type': 'text/html' }, chunks: [page('Home')] },
      '/about': { headers: { 'content-type': 'text/html' }, chunks: [page('About')] },
      '/contact': { headers: { 'content-type': 'text/html' }, chunks: [page('Contact')] },
    };
    const report = await scanRoutes('https://store.example', routes, {
      maxTotalBytes: limit,
      uaProbes: false,
    });

    assert.ok(report.coverage.bytesRead <= limit, `read ${report.coverage.bytesRead} of ${limit}`);
    assert.ok(
      report.coverage.bytesRead >= limit * 0.5,
      `the scan never approached the cap (${report.coverage.bytesRead}), so this proves nothing`,
    );
    assert.ok(report.coverage.unmeasured > 0, 'a spent byte budget should leave checks unmeasured');
  });

  it('never grades a body the byte budget cut short', async () => {
    // Reserving the per-response CAP is what makes the budget safe under
    // concurrency, and it means a request can be granted less than it asked
    // for. Such a read came back `ok: true` with a short or empty body and no
    // failure, so checks graded a fragment as the site's content: a site whose
    // robots.txt declares its sitemap was reported as not declaring it.
    const page = (label: string): string =>
      `<html lang="en"><head><title>${label}</title></head><body><main><h1>${label}</h1>` +
      `<p>${'Real server-rendered copy. '.repeat(300)}</p></main></body></html>`;
    const routes = {
      ...GOOD_ROUTES,
      '/': { headers: { 'content-type': 'text/html' }, chunks: [page('Home')] },
      '/about': { headers: { 'content-type': 'text/html' }, chunks: [page('About')] },
      '/contact': { headers: { 'content-type': 'text/html' }, chunks: [page('Contact')] },
      '/privacy': { headers: { 'content-type': 'text/html' }, chunks: [page('Privacy')] },
    };
    const full = await scanRoutes('https://store.example', routes, { uaProbes: false });
    const starved = await scanRoutes('https://store.example', routes, {
      maxTotalBytes: 131_072,
      uaProbes: false,
    });

    const fullById = new Map(full.checks.map((check) => [check.id, check.status]));
    for (const check of starved.checks) {
      if (check.status === 'na') continue;
      assert.equal(
        check.status,
        fullById.get(check.id),
        `${check.id} changed verdict because its body was cut short: ${check.evidence}`,
      );
    }
  });

  it('leaves an explicitly-set per-response cap alone when the budget can cover it', async () => {
    // Clamping to total/concurrent unconditionally truncated pages that fit
    // comfortably: 4 MiB total with a 2 MiB cap became a 699 KiB cap, and a
    // 1 MiB homepage that used to be read whole came back in part.
    const big = `<html lang="en"><head><title>Big</title><meta name="description" content="x">
      </head><body><main><h1>Big</h1><p>${'Real copy. '.repeat(98_000)}</p></main></body></html>`;
    const routes = {
      ...GOOD_ROUTES,
      '/': { headers: { 'content-type': 'text/html' }, chunks: [big] },
    };
    assert.ok(big.length > 1_000_000, `fixture is only ${big.length} bytes`);

    const explicit = await scanRoutes('https://big.example', routes, {
      maxTotalBytes: 4 * 1024 * 1024,
      maxResponseBytes: 2 * 1024 * 1024,
      uaProbes: false,
    });
    const defaults = await scanRoutes('https://big.example', routes, { uaProbes: false });

    assert.equal(explicit.score, defaults.score);
    assert.equal(explicit.coverage.unmeasured, 0);
    assert.ok(
      !explicit.warnings.some((warning) => warning.includes('read only in part')),
      `the homepage fits in the cap the caller set: ${JSON.stringify(explicit.warnings)}`,
    );
  });

  it('lowers the per-response cap to a share the total budget can honour', async () => {
    // A response reserves its CAP before reading. With maxTotalBytes below
    // maxConcurrent * maxResponseBytes the first request claimed everything
    // and the rest were refused, so a small budget spent almost none of itself
    // and measured almost nothing.
    const fat = `<html lang="en"><head><title>Fat</title></head><body><main><h1>Fat</h1><p>${'x'.repeat(200_000)}</p></main></body></html>`;
    const routes = {
      ...GOOD_ROUTES,
      '/': { headers: { 'content-type': 'text/html' }, chunks: [fat] },
    };
    const limit = 65_536;
    const report = await scanRoutes('https://store.example', routes, {
      maxTotalBytes: limit,
      uaProbes: false,
    });

    assert.ok(report.coverage.bytesRead <= limit, `read ${report.coverage.bytesRead} of ${limit}`);
    // The point of the clamp: with a 2 MiB cap against a 64 KiB budget, the
    // homepage claimed the lot and every later request was refused. Lowering
    // the cap lets the whole scan run inside the same budget.
    assert.ok(report.coverage.requestsMade > 20, `only ${report.coverage.requestsMade} requests`);
    assert.ok(
      report.coverage.unmeasured < report.coverage.checks / 4,
      `${report.coverage.unmeasured} of ${report.coverage.checks} checks could not be measured`,
    );
    assert.ok(
      report.warnings.some((warning) => warning.includes('read only in part')),
      `a truncated homepage must say so: ${JSON.stringify(report.warnings)}`,
    );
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
      honeyguideError('URL_BLOCKED', { reason: 'not-in-allowlist' }),
    );
  });

  it('signal cancels a scan that has not started yet', async () => {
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
      honeyguideError('TARGET_UNREACHABLE', { kind: 'aborted' }),
    );
  });

  it('signal cancels a scan that is already under way', async () => {
    // Aborting before the first request only proves the entry check. The
    // interesting case is a signal that fires while requests are in flight.
    const controller = new AbortController();
    let requestsSeen = 0;
    const { fetch: routed } = routedFetch(GOOD_ROUTES);
    const slowFetch = (async (url: string, init: RequestInit) => {
      requestsSeen += 1;
      if (requestsSeen === 2) controller.abort();
      await new Promise((resolve) => setTimeout(resolve, 5));
      return routed(url, init);
    }) as unknown as typeof fetch;

    // Either outcome is honest: a rejection naming the abort, or a report that
    // says work was cut short. A complete-looking report is not.
    const outcome = await checkReadiness('https://store.example', {
      fetch: slowFetch,
      resolveDns: stubResolver({}),
      signal: controller.signal,
      uaProbes: false,
    }).then(
      (report) => ({ kind: 'report' as const, report }),
      (error: unknown) => ({ kind: 'error' as const, error }),
    );

    if (outcome.kind === 'error') {
      assert.ok(outcome.error instanceof HoneyguideError, 'a cancelled scan threw a foreign error');
      // An abort is in the report as a cancelled budget, so the scan names one of these.
      assert.ok(
        outcome.error.code === 'ABORTED' || outcome.error.code === 'BUDGET_EXCEEDED',
        `a cancelled scan threw ${outcome.error.code}`,
      );
    } else {
      assert.ok(
        outcome.report.coverage.unmeasured > 0 || outcome.report.warnings.length > 0,
        'a cancelled scan reported no unmeasured checks and no warnings',
      );
    }

    assert.ok(requestsSeen >= 2, 'the abort should have happened mid-flight');
    // The assertion that fails when the abort handler is disabled: a scan that
    // ignores the signal goes on to make thirty-odd requests. Only what was
    // already in flight when the signal fired (at most `maxConcurrent`) may
    // follow the second request.
    assert.ok(
      requestsSeen <= 2 + 6,
      `${requestsSeen} requests were made after the signal fired: the abort was ignored`,
    );
  });

  it('finishes within the deadline end to end, not only per request', async () => {
    // Every stage -- fetch fan-out, checks, probes -- must be inside the same
    // clock. A deadline applied per request lets a scan of forty 300ms requests
    // run for many times its stated bound.
    const { fetch: routed } = routedFetch(GOOD_ROUTES);
    // Like a real transport, the request ends when its signal fires.
    const slowFetch = (async (url: string, init: RequestInit) => {
      await new Promise<void>((resolve, reject) => {
        setTimeout(resolve, 300);
        init.signal?.addEventListener('abort', () => {
          const error = new Error('aborted');
          error.name = 'AbortError';
          reject(error);
        });
      });
      return routed(url, init);
    }) as unknown as typeof fetch;

    const { elapsedMs, outcome: settled } = await runOnFakeClock(async () =>
      checkReadiness('https://store.example', {
        fetch: slowFetch,
        resolveDns: stubResolver({}),
        deadlineMs: 1_000,
        uaProbes: false,
      }).then(
        () => 'report',
        (error: unknown) => (error instanceof HoneyguideError ? error.code : 'foreign error'),
      ),
    );
    assert.equal(settled.status, 'fulfilled');
    const outcome = (settled as PromiseFulfilledResult<string>).value;

    assert.equal(elapsedMs, 1_000, `a 1000ms deadline let the scan run for ${elapsedMs}ms`);
    // A report (cut short and saying so), or the scan's own deadline/budget
    // error. Anything else is a transport or programming error leaking out.
    assert.ok(
      outcome === 'report' || outcome === 'DEADLINE_EXCEEDED' || outcome === 'BUDGET_EXCEEDED',
      `unexpected outcome ${outcome}`,
    );
  });

  it('timeoutMs is applied per request', async () => {
    const waits: number[] = [];
    const slowFetch = (async (_url: string, init: RequestInit) => {
      const requested = Date.now();
      return new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => {
          waits.push(Date.now() - requested);
          const error = new Error('aborted');
          error.name = 'AbortError';
          reject(error);
        });
      });
    }) as unknown as typeof fetch;

    const { outcome } = await runOnFakeClock(async () =>
      checkReadiness('https://slow.example', {
        fetch: slowFetch,
        resolveDns: stubResolver({}),
        timeoutMs: 120,
        uaProbes: false,
      }),
    );
    assert.equal(outcome.status, 'rejected');
    assert.ok(
      honeyguideError('TARGET_UNREACHABLE', { kind: 'timeout' })(
        (outcome as PromiseRejectedResult).reason,
      ),
    );
    assert.ok(waits.length > 0, 'no request reached the transport');
    assert.deepEqual([...new Set(waits)], [120], 'each request ends at its 120ms timeout');
  });
});
