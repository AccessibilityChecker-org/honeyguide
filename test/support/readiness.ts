/**
 * Offline harness for the readiness audit. The routes have the pathname as key, and each one gives
 * a real `Response` object with a real streaming body, so the tests use the read path of
 * production, the size caps included. DNS is a stub that gives a public address, because the URL
 * policy refuses to run without address checks.
 */

import { checkReadiness } from '../../src/readiness/index.js';
import type { ReadinessOptions } from '../../src/readiness/index.js';
import type { HttpResponse } from '../../src/net/http-client.js';
import type { ReadinessCheck, ReadinessReport, ScanContext } from '../../src/readiness/types.js';
import type { StubResponseSpec } from './net.js';
import { fetchWith, stubFetch, stubResolver } from './net.js';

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

  const wrapped = fetchWith(async (input, init) => {
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(init.headers ?? {})) {
      headers[name.toLowerCase()] = value;
    }
    current = {
      method: init.method ?? 'GET',
      headers,
      body: typeof init.body === 'string' ? init.body : undefined,
    };
    recorded.push({ url: input, method: current.method, headers });
    return stub.fetch(input, init);
  });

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
  const dispatch = fetchWith(async (input: string, init: RequestInit) => {
    requests.push(input);
    return (routed.get(new URL(input).origin) ?? fallback)(input, init);
  });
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

const PROBE_PATH = /honeyguide-(probe|missing)-[0-9a-z]+/g;

/**
 * `text` with one fixed token in the two paths that the scanner makes from the time. The evidence
 * names those paths, so two scans of one site are equal only after this step.
 */
export function fixedProbePaths(text: string): string {
  return text.replace(PROBE_PATH, 'honeyguide-$1-token');
}

/** A report, or a part of one, as plain data with `fixedProbePaths`. */
export function withFixedProbePaths(value: unknown): unknown {
  const data: unknown = JSON.parse(fixedProbePaths(JSON.stringify(value)));
  return data;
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

/**
 * A response with only the given fields, for a unit test of one function that reads those fields.
 * A key that `HttpResponse` does not have is a type error.
 */
export function partialResponse(fields: {
  readonly [Key in keyof HttpResponse]?: unknown;
}): HttpResponse {
  return fields as unknown as HttpResponse;
}

/**
 * A scan context with only the given fields, for a unit test of one function that reads those
 * fields. A key that `ScanContext` does not have is a type error.
 */
export function partialContext(fields: {
  readonly [Key in keyof ScanContext]?: unknown;
}): ScanContext {
  return fields as unknown as ScanContext;
}
