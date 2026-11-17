/** Security and trust checks: the signals that tell an agent whether an origin is safe. */

import parsePolicy from 'content-security-policy-parser';

import { defineChecks } from '../types.js';
import type { CheckResult, ScanContext } from '../types.js';

/**
 * `max-age=0` removes an HSTS policy, so the header alone is not a pass.
 *
 * @see https://www.rfc-editor.org/rfc/rfc6797.html#section-6.1.1
 */
function hstsMaxAge(headerValue: string): number | null {
  // RFC 6797 §6.1: a directive name that occurs twice makes the header invalid. §8.1: of two HSTS
  // headers, which arrive joined with a comma, the user agent uses the first.
  const first = headerValue.split(',')[0] ?? '';
  const directives = first.split(';').map((part) => part.trim());
  const maxAges = directives.filter((directive) => /^max-age\s*=/i.test(directive));
  if (maxAges.length !== 1) return null;
  const match = /^max-age\s*=\s*(?:"(\d+)"|(\d+))\s*$/i.exec(maxAges[0] ?? '');
  if (match === null) return null;
  const seconds = Number.parseInt(match[1] ?? match[2] ?? '', 10);
  return Number.isSafeInteger(seconds) ? seconds : null;
}

function finalUrl(context: ScanContext): string {
  return context.page.url === '' ? context.origin : context.page.url;
}

function httpsTransport(context: ScanContext): CheckResult {
  // An HTTPS URL that redirects to HTTP is not an HTTPS site.
  const landed = finalUrl(context);
  const servedOverHttps = landed.startsWith('https:');
  if (!servedOverHttps) {
    const downgraded = context.origin.startsWith('https:');
    return {
      status: 'fail',
      evidence: downgraded
        ? `the request for ${context.origin} ended at ${landed}, which does not use HTTPS`
        : `${landed} does not use HTTPS`,
    };
  }

  const header = context.page.headers.text('strict-transport-security');
  if (header === '') {
    return {
      status: 'partial',
      evidence: `${landed} uses HTTPS and sends no Strict-Transport-Security header`,
    };
  }
  const maxAge = hstsMaxAge(header);
  if (maxAge === null) {
    return {
      status: 'partial',
      evidence: `${landed} uses HTTPS, and its Strict-Transport-Security header has no valid max-age ("${header.slice(0, 60)}")`,
    };
  }
  if (maxAge === 0) {
    return {
      status: 'partial',
      evidence: `${landed} uses HTTPS, and its Strict-Transport-Security header has max-age=0, which turns the policy off`,
    };
  }
  return {
    status: 'pass',
    evidence: `${landed} uses HTTPS and sends Strict-Transport-Security with max-age=${maxAge}`,
  };
}

/** Duplicate headers arrive joined as `"value, value"`. Browsers apply an identical duplicate. */
const VALID_XCTO = /^\s*nosniff\s*(?:,\s*nosniff\s*)*$/i;
const VALID_REFERRER_POLICY =
  /^\s*(?:no-referrer|no-referrer-when-downgrade|origin|origin-when-cross-origin|same-origin|strict-origin|strict-origin-when-cross-origin|unsafe-url)\s*(?:,\s*(?:no-referrer|no-referrer-when-downgrade|origin|origin-when-cross-origin|same-origin|strict-origin|strict-origin-when-cross-origin|unsafe-url)\s*)*$/i;
const VALID_FRAME_OPTIONS = /^\s*(deny|sameorigin)\s*(?:,\s*\1\s*)*$/i;

/** The CSP directives that restrict a page. `report-uri` and `upgrade-insecure-requests` do not. */
const RESTRICTIVE_DIRECTIVES: ReadonlySet<string> = new Set([
  'default-src',
  'script-src',
  'script-src-elem',
  'script-src-attr',
  'style-src',
  'style-src-elem',
  'style-src-attr',
  'object-src',
  'base-uri',
  'form-action',
  'frame-ancestors',
  'frame-src',
  'child-src',
  'worker-src',
  'connect-src',
  'img-src',
  'media-src',
  'font-src',
  'manifest-src',
  'fenced-frame-src',
]);

/** The directives that restrict by their presence and have no source list. */
const STANDALONE_DIRECTIVES: ReadonlySet<string> = new Set([
  'sandbox',
  'require-trusted-types-for',
  'trusted-types',
  'block-all-mixed-content',
]);

/**
 * A policy as a map from directive name to source list. Duplicate headers arrive joined with a
 * comma, which cannot occur in a directive. Browsers enforce the intersection of the policies,
 * which is at least as strict as this merge.
 */
function parseCsp(value: string): Map<string, string[]> {
  const directives = new Map<string, string[]>();
  for (const policy of value.split(',')) {
    for (const [name, sources] of parsePolicy(policy)) {
      if (!directives.has(name)) directives.set(name, [...sources]);
    }
  }
  return directives;
}

/** The source expressions that permit each origin: `frame-ancestors https:` restricts nothing. */
const PERMITS_EVERYTHING: ReadonlySet<string> = new Set(['*', 'http:', 'https:', '*:*']);

/** `https://*` and `http://*` are host-source forms of `*`, and `https://*:*` adds each port. */
const WILDCARD_HOST = /^(?:https?:\/\/)?\*(?::\*)?$/i;

function narrows(sources: readonly string[]): boolean {
  if (sources.length === 0) return false;
  return !sources.some((source) => permitsEveryOrigin(source));
}

function permitsEveryOrigin(source: string): boolean {
  const lower = source.toLowerCase();
  return PERMITS_EVERYTHING.has(lower) || WILDCARD_HOST.test(lower);
}

function enforcesSomething(csp: string): boolean {
  for (const [name, sources] of parseCsp(csp)) {
    if (STANDALONE_DIRECTIVES.has(name)) return true;
    if (RESTRICTIVE_DIRECTIVES.has(name) && narrows(sources)) return true;
  }
  return false;
}

function restrictsFraming(csp: string): boolean {
  const sources = parseCsp(csp).get('frame-ancestors');
  return sources !== undefined && narrows(sources);
}

interface HeaderTally {
  readonly present: string[];
  readonly weak: string[];
}

function tallySecurityHeaders(context: ScanContext): HeaderTally {
  const headers = context.page.headers;
  const enforcedCsp = headers.text('content-security-policy').trim();
  const reportOnlyCsp = headers.text('content-security-policy-report-only').trim();
  const frameOptions = headers.text('x-frame-options');

  const present: string[] = [];
  const weak: string[] = [];

  // A report-only policy enforces nothing.
  if (enforcesSomething(enforcedCsp)) present.push('Content-Security-Policy');
  else if (reportOnlyCsp !== '') weak.push('Content-Security-Policy is report-only');
  else if (enforcedCsp !== '') weak.push('Content-Security-Policy restricts no resource type');

  const xcto = headers.text('x-content-type-options');
  if (VALID_XCTO.test(xcto)) present.push('X-Content-Type-Options');
  else if (xcto !== '') weak.push(`X-Content-Type-Options is "${xcto.slice(0, 30)}"`);

  if (VALID_FRAME_OPTIONS.test(frameOptions) || restrictsFraming(enforcedCsp)) {
    present.push('a frame policy');
  } else if (frameOptions !== '') {
    weak.push(`X-Frame-Options is "${frameOptions.slice(0, 30)}"`);
  }

  const referrerPolicy = headers.text('referrer-policy');
  if (VALID_REFERRER_POLICY.test(referrerPolicy)) present.push('Referrer-Policy');
  else if (referrerPolicy !== '') weak.push(`Referrer-Policy is "${referrerPolicy.slice(0, 30)}"`);

  return { present, weak };
}

function securityHeaders(context: ScanContext): CheckResult {
  const { present, weak } = tallySecurityHeaders(context);
  const note = weak.length === 0 ? '' : `. Without effect: ${weak.join(', ')}`;
  const url = finalUrl(context);
  if (present.length >= 1) {
    return {
      status: present.length >= 3 ? 'pass' : 'partial',
      evidence: `${url} sends ${present.length} of the 4 security headers: ${present.join(', ')}${note}`,
    };
  }
  return {
    status: 'fail',
    evidence: `${url} sends none of the 4 security headers with a value that has an effect: Content-Security-Policy, X-Content-Type-Options, a frame policy, Referrer-Policy${note}`,
  };
}

export const securityChecks = defineChecks([
  {
    id: 'https-transport',
    name: 'HTTPS with HSTS',
    category: 'security',
    bucket: 'core',
    weight: 4,
    audiences: [],
    remediation:
      'Use HTTPS and send Strict-Transport-Security. Agents rate a site without HTTPS lower, or refuse it.',
    run: httpsTransport,
  },
  {
    id: 'security-headers',
    name: 'Security headers',
    category: 'security',
    bucket: 'core',
    weight: 4,
    audiences: [],
    remediation:
      'Add Content-Security-Policy, X-Content-Type-Options: nosniff, a frame policy, and Referrer-Policy. An agent uses these headers to decide if it is safe to make a purchase or send a form on the site.',
    run: securityHeaders,
  },
]);
