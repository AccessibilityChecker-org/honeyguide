import { isSameSite } from '../analysis/site.js';
import { storefrontMcp } from '../analysis/storefront-mcp.js';
import type { HttpResponse } from '../../net/http-client.js';
import { originOf } from '../../net/http-client.js';
import { asRecord, isRecord, parseJsonValue } from '../../validate.js';
import type { ScanContext } from '../types.js';

const MAX_ENDPOINTS = 5;

export type EndpointProvenance = 'origin-derived' | 'target-supplied';

export interface EndpointCandidate {
  readonly url: string;
  readonly provenance: EndpointProvenance;
}

/** The characters that end a URL written in prose, markdown or HTML. */
const URL_TERMINATOR = /[\s)"'<>\]]/;

/**
 * The URLs in a document that name an MCP endpoint. A scan, not a regular expression: a pattern
 * with `/` and `:` in its character class backtracks from each `http://`.
 */
function mcpUrlsIn(body: string): string[] {
  const urls: string[] = [];
  let at = 0;
  for (;;) {
    at = indexOfIgnoringCase(body, 'http', at);
    if (at === -1) return urls;
    if (
      !startsWithIgnoringCase(body, 'http://', at) &&
      !startsWithIgnoringCase(body, 'https://', at)
    ) {
      at += 4;
      continue;
    }
    let end = at;
    while (end < body.length && !URL_TERMINATOR.test(body.charAt(end))) end += 1;
    const url = body.slice(at, end);
    if (indexOfIgnoringCase(url, 'mcp', 0) !== -1) urls.push(url);
    at = end;
  }
}

/**
 * A search without regard to case that gives an index in the original string. `'İ'.toLowerCase()`
 * is two UTF-16 units, so an index in a lower-case copy does not fit.
 */
function indexOfIgnoringCase(haystack: string, lowerNeedle: string, from: number): number {
  const limit = haystack.length - lowerNeedle.length;
  for (let at = Math.max(0, from); at <= limit; at += 1) {
    if (startsWithIgnoringCase(haystack, lowerNeedle, at)) return at;
  }
  return -1;
}

function startsWithIgnoringCase(haystack: string, lowerNeedle: string, at: number): boolean {
  for (let index = 0; index < lowerNeedle.length; index += 1) {
    if (haystack.charAt(at + index).toLowerCase() !== lowerNeedle[index]) return false;
  }
  return true;
}

/**
 * The origin that the active probes contact. The target selects the homepage redirect, so the probe
 * follows it only to `www.` or HTTPS on the same host, or to a permitted host.
 */
export function probeOrigin(context: ScanContext): string {
  const { origin, finalOrigin, options } = context;
  if (isSameSite(origin, finalOrigin) || options.probeAllowCrossOrigin) return finalOrigin;
  const landed = new URL(finalOrigin).hostname;
  return options.probeEndpointHosts.some((host) => host.toLowerCase().trim() === landed)
    ? finalOrigin
    : origin;
}

/** Collect the candidate endpoints, each with its provenance. `allowedEndpoints` filters them. */
export function discoverMcpEndpoints(context: ScanContext): EndpointCandidate[] {
  const base = probeOrigin(context);
  const found = new Map<string, EndpointCandidate>();
  const add = (raw: unknown, provenance: EndpointProvenance): void => {
    if (typeof raw !== 'string' || raw === '') return;
    let absolute: string;
    try {
      absolute = new URL(raw, `${base}/`).toString().replace(/\/$/, '');
    } catch {
      return;
    }
    const existing = found.get(absolute);
    if (existing === undefined) {
      found.set(absolute, { url: absolute, provenance });
      return;
    }
    // A URL from two sources keeps the higher trust.
    if (existing.provenance === 'target-supplied' && provenance === 'origin-derived') {
      found.set(absolute, { url: absolute, provenance });
    }
  };

  for (const response of [context.resources.mcpJson, context.resources.mcpCard]) {
    for (const url of endpointsInManifest(response)) add(url, 'target-supplied');
  }
  const { llms } = context.resources;
  if (llms.ok) {
    for (const url of mcpUrlsIn(llms.body)) add(url, 'target-supplied');
  }
  // The storefront platform wrote this into the page, so it is target-supplied.
  add(storefrontMcp(context)?.endpoint ?? undefined, 'target-supplied');

  add(`${base}/api/mcp`, 'origin-derived');
  add(`${base}/mcp`, 'origin-derived');
  // The `mcp.<domain>` convention, derived from the probe origin.
  const host = new URL(base).hostname.replace(/^www\./, '');
  if (!host.startsWith('mcp.')) add(`https://mcp.${host}`, 'origin-derived');

  return [...found.values()];
}

function endpointsInManifest(response: HttpResponse): string[] {
  if (!response.ok) return [];
  const parsed = parseJsonValue(response.body);
  const urls: string[] = [];
  const collect = (node: unknown): void => {
    const record = asRecord(node);
    if (record === undefined) return;
    urls.push(
      ...[record['url'], record['endpoint'], record['uri']].filter(
        (value): value is string => typeof value === 'string',
      ),
    );
  };
  collect(parsed);
  if (isRecord(parsed)) {
    for (const key of ['servers', 'remotes']) {
      const list = parsed[key];
      if (Array.isArray(list)) for (const entry of list) collect(entry);
    }
  }
  return urls;
}

export interface EndpointTrust {
  /** Permit each cross-origin endpoint that the target named. Default false. */
  readonly allowCrossOrigin: boolean;
  /** The exact hostnames whose cross-origin endpoints the probe may contact. */
  readonly allowedHosts: readonly string[];
}

export function allowedEndpoints(
  candidates: readonly EndpointCandidate[],
  origin: string,
  trust: EndpointTrust,
): EndpointCandidate[] {
  const allowlist = trust.allowedHosts.map((host) => host.toLowerCase().trim());

  return candidates
    .filter((candidate) => {
      if (candidate.provenance === 'origin-derived') return true;
      if (trust.allowCrossOrigin) return true;
      // The same origin, not the same hostname: a different scheme or port is a different
      // destination.
      if (originOf(candidate.url) === origin) return true;
      const host = hostOf(candidate.url);
      return host !== null && allowlist.includes(host);
    })
    .slice(0, MAX_ENDPOINTS);
}

function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
}
