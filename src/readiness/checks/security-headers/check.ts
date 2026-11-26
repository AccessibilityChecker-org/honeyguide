import parsePolicy from 'content-security-policy-parser';
import type { CheckDefinition, CheckResult, ScanContext } from '../../scan-types.js';

/** Duplicate headers arrive joined as `"value, value"`. Browsers apply an identical duplicate. */
const VALID_XCTO = /^\s*nosniff\s*(?:,\s*nosniff\s*)*$/i;

const REFERRER_POLICIES: ReadonlySet<string> = new Set([
  'no-referrer',
  'no-referrer-when-downgrade',
  'origin',
  'origin-when-cross-origin',
  'same-origin',
  'strict-origin',
  'strict-origin-when-cross-origin',
  'unsafe-url',
]);

/** Each comma-separated token must be a policy. */
function isValidReferrerPolicy(value: string): boolean {
  return value.split(',').every((token) => REFERRER_POLICIES.has(token.trim().toLowerCase()));
}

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
  if (isValidReferrerPolicy(referrerPolicy)) present.push('Referrer-Policy');
  else if (referrerPolicy !== '') weak.push(`Referrer-Policy is "${referrerPolicy.slice(0, 30)}"`);

  return { present, weak };
}

function securityHeaders(context: ScanContext): CheckResult {
  const { present, weak } = tallySecurityHeaders(context);
  const note = weak.length === 0 ? '' : `. Without effect: ${weak.join(', ')}`;
  const { url } = context.page;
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

export const securityHeadersCheck: CheckDefinition<'security-headers'> = {
  id: 'security-headers',
  name: 'Security headers',
  category: 'security',
  bucket: 'core',
  weight: 4,
  audiences: [],
  remediation:
    'Add Content-Security-Policy, X-Content-Type-Options: nosniff, a frame policy, and Referrer-Policy. An agent uses these headers to decide if it is safe to make a purchase or send a form on the site.',
  run: securityHeaders,
};
