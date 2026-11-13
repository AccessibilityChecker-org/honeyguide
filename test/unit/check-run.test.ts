/**
 * How the checks of one scan run together: the order of the report, the
 * record of unsent requests per check, and the request limits.
 *
 * The site here makes a page scan send two requests at check time. The
 * homepage declares a storefront MCP endpoint and shows no API, so the origin
 * scan sends neither. The page `/developers` shows an API and declares no
 * endpoint, so `json-error-responses` and `mcp-discovery` each send one.
 */

import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { describe, it, vi } from 'vitest';

import { CHECKS, scanOrigin, scanPage } from '../../src/readiness/index.js';
import type { ReadinessOptions } from '../../src/readiness/index.js';
import type { ReadinessReport } from '../../src/readiness/types.js';
import { stubResolver } from '../support/net.js';
import type { Routes } from '../support/readiness.js';
import { requireCheck, routedFetch } from '../support/readiness.js';

const SITE = 'https://shop.example';
const HTML = { 'content-type': 'text/html' };
const JSON_TYPE = { 'content-type': 'application/json' };

const ROUTES: Routes = {
  '/': {
    headers: HTML,
    chunks: [
      `<html lang="en"><head><title>Shop</title><script>
      window.Shopify = window.Shopify || {}; window.Shopify.MCP = {};
      window.Shopify.MCP.enabled = true;
      window.Shopify.MCP.mcpEndpoint = "https://shop.example/api/mcp-store";
      </script></head><body><main><h1>Shop</h1>
      <p>${'Boots for every trail. '.repeat(30)}</p></main></body></html>`,
    ],
  },
  '/developers': {
    headers: HTML,
    chunks: [
      `<html lang="en"><head><title>Developers</title></head><body><main><h1>Developers</h1>
      <p>${'Read the REST API reference before you start. '.repeat(20)}</p></main></body></html>`,
    ],
  },
  '/api/mcp': {
    headers: JSON_TYPE,
    chunks: ['{"jsonrpc":"2.0","id":1,"result":{"tools":[]}}'],
  },
  '/api/*': { status: 404, headers: JSON_TYPE, chunks: ['{"error":"not found"}'] },
};

type CheckTimeRequest = 'apiError' | 'jsonRpc';
const CHECK_TIME_REQUESTS = 2;

function checkTimeRequest(url: string): CheckTimeRequest | null {
  const { pathname } = new URL(url);
  if (pathname.startsWith('/api/honeyguide-missing-')) return 'apiError';
  return pathname === '/api/mcp' ? 'jsonRpc' : null;
}

interface PageScanRun {
  readonly report: ReadinessReport;
  /** The requests of the page scan, without the requests of the origin scan. */
  readonly sent: readonly string[];
  /** The most requests in flight at one moment in the page scan. */
  readonly peak: number;
}

interface Site {
  readonly options: Partial<ReadinessOptions>;
  readonly sent: string[];
  /** The most requests in flight at one moment since `startWaits`. */
  readonly peak: () => number;
  /** Starts the waits. The MCP probe of the origin scan also posts to `/api/mcp`. */
  readonly startWaits: () => void;
}

/** A site whose two check-time responses wait for the given number of milliseconds. */
function site(waitMs: Partial<Record<CheckTimeRequest, number>>): Site {
  const { fetch: routed } = routedFetch(ROUTES);
  const sent: string[] = [];
  let inFlight = 0;
  let peak = 0;
  let waits = false;
  const counted = (async (url: string, init: RequestInit) => {
    sent.push(`${init.method ?? 'GET'} ${new URL(url).pathname.replace(/missing-.*/, 'missing')}`);
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    try {
      const kind = waits ? checkTimeRequest(url) : null;
      const wait = kind === null ? undefined : waitMs[kind];
      if (wait !== undefined) await sleep(wait, undefined, { signal: init.signal ?? undefined });
      return await routed(url, init);
    } finally {
      inFlight -= 1;
    }
  }) as unknown as typeof fetch;
  return {
    options: { fetch: counted, resolveDns: stubResolver({}), uaProbes: false, probe: true },
    sent,
    peak: () => peak,
    startWaits: (): void => {
      waits = true;
      peak = 0;
    },
  };
}

async function scanDevelopers(
  waitMs: Partial<Record<CheckTimeRequest, number>>,
  pageOptions: Partial<ReadinessOptions> = {},
): Promise<PageScanRun> {
  const { options, sent, peak, startWaits } = site(waitMs);
  const origin = await scanOrigin(SITE, options);
  const before = sent.length;
  startWaits();
  const report = await scanPage(`${SITE}/developers`, origin, { ...options, ...pageOptions });
  return { report, sent: sent.slice(before), peak: peak() };
}

/** The report without the two fields that hold a clock value. */
function stable(report: ReadinessReport): unknown {
  return { ...report, checkedAt: '', coverage: { ...report.coverage, elapsedMs: 0 } };
}

const UA_PROBES_OFF =
  'user-agent probes were disabled, so whether AI crawlers are blocked was not measured: ' +
  'the score is not comparable to a scan with them on';

const unmeasuredIds = (report: ReadinessReport): string[] =>
  report.checks.filter((check) => check.unmeasured === true).map((check) => check.id);

describe('readiness: the checks of one scan', () => {
  it('reports the checks in registry order with the result of each request', async () => {
    const { report, sent } = await scanDevelopers({ apiError: 40 });

    assert.deepEqual(
      report.checks.map((check) => check.id),
      CHECKS.map((check) => check.id),
    );
    assert.equal(
      requireCheck(report, 'json-error-responses').evidence,
      'unknown API path returns HTTP 404 with a JSON body',
    );
    assert.equal(
      requireCheck(report, 'mcp-discovery').evidence,
      'live MCP endpoint at /api/mcp but no discovery document',
    );
    assert.deepEqual(unmeasuredIds(report), []);
    assert.deepEqual([...sent].sort(), [
      'GET /api/honeyguide-missing',
      'GET /developers',
      'POST /api/mcp',
    ]);
  });

  it('gives the same report when the responses arrive in the other order', async () => {
    const slowApiError = await scanDevelopers({ apiError: 40 });
    const slowJsonRpc = await scanDevelopers({ jsonRpc: 40 });

    assert.deepEqual(stable(slowJsonRpc.report), stable(slowApiError.report));
  });

  it('marks only the check whose request the budget refused', async () => {
    // The page and the API error probe use the two requests. The JSON-RPC
    // request is refused while the API error probe still waits for its answer.
    const { report, sent } = await scanDevelopers({ apiError: 40 }, { maxRequests: 2 });

    assert.deepEqual(unmeasuredIds(report), ['mcp-discovery']);
    assert.equal(
      requireCheck(report, 'mcp-discovery').evidence,
      'not measured: the 2-request budget was spent',
    );
    assert.equal(requireCheck(report, 'json-error-responses').status, 'pass');
    assert.deepEqual(sent, ['GET /developers', 'GET /api/honeyguide-missing']);
    assert.deepEqual(report.warnings, [
      'the scan stopped early because the 2-request budget was spent: some evidence may be incomplete',
      UA_PROBES_OFF,
    ]);
  });

  it('marks both checks when the budget covers only the page', async () => {
    const { report, sent } = await scanDevelopers({}, { maxRequests: 1 });

    assert.deepEqual(unmeasuredIds(report), ['json-error-responses', 'mcp-discovery']);
    assert.deepEqual(sent, ['GET /developers']);
  });

  it('marks a check whose request the URL policy refused', async () => {
    const toPrivateHost: Routes = {
      ...ROUTES,
      '/api/*': { status: 302, headers: { location: 'https://internal.example/' } },
    };
    const { fetch } = routedFetch(toPrivateHost);
    const options = {
      fetch,
      resolveDns: stubResolver({ 'internal.example': ['10.0.0.1'] }),
      uaProbes: false,
      probe: true,
    };
    const origin = await scanOrigin(SITE, options);
    const report = await scanPage(`${SITE}/developers`, origin, options);

    assert.deepEqual(unmeasuredIds(report), ['json-error-responses']);
    assert.equal(
      requireCheck(report, 'json-error-responses').evidence,
      'not measured: a request this check needed was not sent',
    );
  });

  it('lists the warnings of failed checks in registry order', async () => {
    const late = CHECKS.find((check) => check.id === 'json-error-responses');
    const early = CHECKS.find((check) => check.id === 'llms-quality');
    assert.ok(late !== undefined && early !== undefined);
    const slowFailure = vi.spyOn(early, 'run').mockImplementation(async () => {
      await sleep(40);
      throw new Error('slow failure');
    });
    const fastFailure = vi.spyOn(late, 'run').mockImplementation(() => {
      throw new Error('fast failure');
    });

    try {
      const { options } = site({});
      const origin = await scanOrigin(SITE, options);
      const report = await scanPage(`${SITE}/developers`, origin, options);

      assert.deepEqual(report.warnings, [
        'llms-quality could not be measured: slow failure',
        'json-error-responses could not be measured: fast failure',
        UA_PROBES_OFF,
      ]);
      assert.deepEqual(unmeasuredIds(report), ['llms-quality', 'json-error-responses']);
    } finally {
      slowFailure.mockRestore();
      fastFailure.mockRestore();
    }
  });

  it('sends one request for a probe that two page scans need', async () => {
    const { options, sent, startWaits } = site({ apiError: 40, jsonRpc: 40 });
    const origin = await scanOrigin(SITE, options);
    const before = sent.length;
    startWaits();
    const [first, second] = await Promise.all([
      scanPage(`${SITE}/developers`, origin, options),
      scanPage(`${SITE}/developers`, origin, options),
    ]);

    assert.deepEqual(sent.slice(before).sort(), [
      'GET /api/honeyguide-missing',
      'GET /developers',
      'GET /developers',
      'POST /api/mcp',
    ]);
    assert.deepEqual(first.checks, second.checks);
  });

  it('keeps the requests of the checks inside maxConcurrent', async () => {
    const limited = await scanDevelopers({ apiError: 40, jsonRpc: 40 }, { maxConcurrent: 1 });
    const open = await scanDevelopers({ apiError: 40, jsonRpc: 40 });

    assert.equal(limited.peak, 1);
    assert.deepEqual(unmeasuredIds(limited.report), []);
    assert.ok(open.peak <= CHECK_TIME_REQUESTS, `${open.peak} requests were in flight`);
  });

  it('ends at the scan deadline when the check-time requests get no answer', async () => {
    const DEADLINE_MS = 1_000;
    const NEVER_MS = 60_000;
    const started = Date.now();
    const { report } = await scanDevelopers(
      { apiError: NEVER_MS, jsonRpc: NEVER_MS },
      { deadlineMs: DEADLINE_MS },
    );
    const elapsed = Date.now() - started;

    assert.ok(elapsed < DEADLINE_MS + 1_000, `the scan took ${elapsed}ms`);
    assert.ok(
      report.warnings.some((warning) => warning.includes('1000ms scan deadline was reached')),
      JSON.stringify(report.warnings),
    );
  });
});
