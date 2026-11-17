/** The response headers of a recording: only the headers that the scanner reads stay. */
import parsePolicy from 'content-security-policy-parser';

import { apiDescriptionLinks } from '../../src/readiness/link-header.js';
import type { RawExchange } from '../site-recording.js';
import { mapLoose } from './urls.js';
import type { UrlMapper } from './urls.js';

/** The response headers that the scanner reads, with a value that holds no token. */
const KEPT_HEADERS: ReadonlySet<string> = new Set([
  'content-type',
  'vary',
  'strict-transport-security',
  'x-content-type-options',
  'x-frame-options',
  'referrer-policy',
  'x-robots-tag',
  'last-modified',
  'cf-mitigated',
  'x-amzn-waf-action',
]);
const CSP_HEADERS: ReadonlySet<string> = new Set([
  'content-security-policy',
  'content-security-policy-report-only',
]);
/** A source that names no host: a keyword, a scheme, or a wildcard. */
const CSP_GENERAL_SOURCE = /^(?:'[^']*'|[a-z][a-z0-9+.-]*:|(?:https?:\/\/)?\*(?::\*)?)$/i;

/** A keyword stays, a nonce or a hash loses its value, and a host becomes `x.example`. */
const cleanCspSource = (source: string): string => {
  if (!CSP_GENERAL_SOURCE.test(source)) return 'x.example';
  return source.replace(/^'(nonce|sha\d+)-.*'$/i, "'$1-x'");
};

/**
 * Keep each directive of a policy, and what its sources permit. The scanner
 * reads which directives restrict a resource, and not which hosts they name.
 */
const sanitiseCsp = (value: string): string =>
  value
    .split(',')
    .map((policy) =>
      [...parsePolicy(policy)]
        .map(([name, sources]) => [name, ...new Set(sources.map(cleanCspSource))].join(' '))
        .join('; '),
    )
    .join(', ');
/** Headers of which the scanner reads only that they exist. */
const PRESENCE_HEADERS: ReadonlySet<string> = new Set(['x-dd-b', 'x-px-blocked', 'x-payment-info']);
/** The cookies by which the scanner knows a block of a bot-protection vendor. */
const BLOCK_COOKIES: ReadonlySet<string> = new Set(['datadome', '_pxhd']);
const AKAMAI_SERVER = /Akamai(?:GHost|NetStorage)/i;

/** The headers of which the scanner reads a part of the value. Null removes the header. */
const HEADER_VALUES: Readonly<
  Record<string, (value: string, base: string, mapUrl: UrlMapper) => string | null>
> = {
  location: (value, base, mapUrl) => mapLoose(mapUrl, value, base),
  link: (value, base, mapUrl) => {
    const targets = apiDescriptionLinks(value, base, new Set());
    if (targets.length === 0) return null;
    return targets.map((url) => `<${mapUrl(url)}>; rel="service-desc"`).join(', ');
  },
  server: (value) => AKAMAI_SERVER.exec(value)?.[0] ?? null,
  'set-cookie': (value) => {
    const cookie = value.split('=', 1)[0]?.trim() ?? '';
    return BLOCK_COOKIES.has(cookie) ? `${cookie}=x` : null;
  },
};

const sanitiseHeader = (
  name: string,
  value: string,
  base: string,
  mapUrl: UrlMapper,
): string | null => {
  const clean = Object.hasOwn(HEADER_VALUES, name) ? HEADER_VALUES[name] : undefined;
  if (clean !== undefined) return clean(value, base, mapUrl);
  if (KEPT_HEADERS.has(name)) return value.replace(/charset=[^;\s]+/i, 'charset=utf-8');
  if (CSP_HEADERS.has(name)) return sanitiseCsp(value);
  return PRESENCE_HEADERS.has(name) ? 'x' : null;
};

export const sanitiseHeaders = (raw: RawExchange, mapUrl: UrlMapper): Record<string, string> => {
  const headers: Record<string, string> = {};
  for (const [rawName, value] of raw.headers) {
    const name = rawName.toLowerCase();
    const clean = sanitiseHeader(name, value, raw.url, mapUrl);
    if (clean === null) continue;
    const earlier = headers[name];
    // One line for each `Set-Cookie`, and a comma between two values of another header.
    const separator = name === 'set-cookie' ? '\n' : ', ';
    headers[name] = earlier === undefined ? clean : `${earlier}${separator}${clean}`;
  }
  return headers;
};
