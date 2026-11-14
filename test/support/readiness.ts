/**
 * Offline harness for the readiness audit. The routes have the pathname as key, and each one gives
 * a real `Response` object with a real streaming body, so the tests use the read path of
 * production, the size caps included. DNS is a stub that gives a public address, because the URL
 * policy refuses to run without address checks.
 */

import { checkReadiness } from '../../src/readiness/index.js';
import type { ReadinessOptions } from '../../src/readiness/index.js';
import type { ReadinessCheck, ReadinessReport } from '../../src/readiness/types.js';
import type { StubResponseSpec } from './net.js';
import { stubFetch, stubResolver } from './net.js';

export interface RequestFacts {
  readonly method: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string | undefined;
}

export type Route = StubResponseSpec | ((request: RequestFacts) => StubResponseSpec);

export type Routes = Readonly<Record<string, Route>>;

/**
 * Build a fetch stand-in from a route table.
 *
 * Two conventions carried over from the original suite: `'/#md'` serves the
 * homepage under `Accept: text/markdown`, and `'/api/*'` catches the
 * dynamically named API-error probe.
 */
export function routedFetch(routes: Routes): {
  fetch: typeof fetch;
  requests: { url: string; method: string; headers: Record<string, string> }[];
} {
  const recorded: { url: string; method: string; headers: Record<string, string> }[] = [];
  let current: RequestFacts = { method: 'GET', headers: {}, body: undefined };

  const stub = stubFetch((url) => {
    const path = new URL(url).pathname;
    const accept = current.headers['accept'] ?? '';
    let route =
      path === '/' && accept.includes('markdown') && routes['/#md'] !== undefined
        ? routes['/#md']
        : routes[path];
    if (route === undefined && path.startsWith('/api/')) route = routes['/api/*'];
    if (route === undefined) return undefined;
    return typeof route === 'function' ? route(current) : route;
  });

  const wrapped: typeof fetch = (async (input: string, init: RequestInit) => {
    const headers: Record<string, string> = {};
    if (
      init.headers !== undefined &&
      typeof init.headers === 'object' &&
      !Array.isArray(init.headers)
    ) {
      for (const [name, value] of Object.entries(init.headers as Record<string, string>)) {
        headers[name.toLowerCase()] = value;
      }
    }
    current = {
      method: init.method ?? 'GET',
      headers,
      body: typeof init.body === 'string' ? init.body : undefined,
    };
    recorded.push({ url: input, method: current.method, headers });
    return stub.fetch(input, init);
  }) as unknown as typeof fetch;

  return { fetch: wrapped, requests: recorded };
}

/**
 * A fetch stand-in with one route table per origin, for a site whose homepage
 * redirects to another host. An origin without a table answers 404 to every
 * path. `requests` lists every URL that the scanner requested, on any origin.
 */
export function originRoutedFetch(sites: Readonly<Record<string, Routes>>): {
  fetch: typeof fetch;
  requests: string[];
} {
  const requests: string[] = [];
  const fallback = routedFetch({}).fetch;
  const routed = new Map(
    Object.entries(sites).map(([origin, routes]) => [origin, routedFetch(routes).fetch]),
  );
  const dispatch = (async (input: string, init: RequestInit) => {
    requests.push(input);
    return (routed.get(new URL(input).origin) ?? fallback)(input, init);
  }) as unknown as typeof fetch;
  return { fetch: dispatch, requests };
}

/** Scan a site against a route table, with DNS and user-agent probes stubbed. */
export async function scanRoutes(
  site: string,
  routes: Routes,
  options: Partial<ReadinessOptions> = {},
): Promise<ReadinessReport> {
  const { fetch: routed } = routedFetch(routes);
  return checkReadiness(site, {
    fetch: routed,
    resolveDns: stubResolver({}),
    ...options,
  });
}

/** Scan with a caller-supplied fetch (for WAF and transport-level scenarios). */
export async function scanWithFetch(
  site: string,
  fetchImpl: typeof fetch,
  options: Partial<ReadinessOptions> = {},
): Promise<ReadinessReport> {
  return checkReadiness(site, {
    fetch: fetchImpl,
    resolveDns: stubResolver({}),
    ...options,
  });
}

/** Index a report's checks by id, for readable assertions. */
export function checksById(report: ReadinessReport): Record<string, ReadinessCheck> {
  return Object.fromEntries(report.checks.map((check) => [check.id, check]));
}

export function requireCheck(report: ReadinessReport, id: string): ReadinessCheck {
  const check = report.checks.find((candidate) => candidate.id === id);
  if (check === undefined) throw new Error(`no check with id ${id} in the report`);
  return check;
}
