/**
 * Does a response come from the site, or from bot protection in front of it?
 *
 * A block page is not the site. A scan that grades it reports the title and
 * the headings of a page that the bot protection wrote, so the scan must
 * know the difference before any check reads the body.
 *
 * A wrong "blocked" verdict costs a site its score, so the rules lean towards
 * "not blocked":
 *
 * - A challenge header counts at each status, because only a challenge
 *   response carries it.
 * - The text of a challenge page counts on a response that is not 2xx, or on
 *   a 2xx page with almost no text of its own. An article that quotes
 *   "Just a moment..." is not a challenge page.
 * - The block marks only name the vendor of a response that is already HTTP
 *   401 or 403. Most of them are also on the normal pages of a protected site.
 */

import type { HttpResponse } from '../net/http-client.js';
import type { PageAccess } from './types.js';

interface BotProtection {
  readonly vendor: string;
  /** A response header, and the value that marks a challenge. */
  readonly challengeHeader?: readonly [name: string, value: RegExp];
  /** Text of the challenge page of the vendor. */
  readonly challengePage?: readonly RegExp[];
  /** Response headers of a request that the vendor blocked. */
  readonly blockHeaders?: readonly (readonly [name: string, value: RegExp])[];
  /** Cookies that the vendor sets on a request that it blocked. */
  readonly blockCookies?: readonly string[];
  /** Text of the block page of the vendor. */
  readonly blockPage?: readonly RegExp[];
}

const ANY_VALUE = /./;

/**
 * The vendors that the scanner knows. Each mark has a source: the vendor
 * docs, or a response that a real site sent to the scanner in November 2026.
 */
const BOT_PROTECTION: readonly BotProtection[] = [
  {
    vendor: 'Cloudflare',
    // Docs: "Detect a Challenge Page response" (developers.cloudflare.com).
    // Seen on indeed.com, glassdoor.com, udemy.com and canva.com, HTTP 403.
    challengeHeader: ['cf-mitigated', /^challenge$/i],
    // `_cf_chl_opt` was in each of those four bodies.
    challengePage: [
      /cf-browser-verification/i,
      /_cf_chl_opt/i,
      /Just a moment\.\.\./i,
      /Checking your browser/i,
    ],
    blockPage: [
      // Seen on upwork.com: HTTP 403, "Sorry, you have been blocked".
      /cf-error-details/i,
      // The gap holds a hostname, so it has a length limit and no `.*`. With
      // `.*`, a crafted 1 MiB body held the event loop for 37 seconds, and no
      // deadline or abort signal can fire while the event loop is held.
      /Access denied \| [^|<>\n]{0,255} used Cloudflare/i,
    ],
  },
  {
    vendor: 'AWS WAF',
    // Docs: "CAPTCHA and Challenge in AWS WAF" (docs.aws.amazon.com).
    // Seen on imdb.com: HTTP 202, `x-amzn-waf-action: challenge`, empty body.
    challengeHeader: ['x-amzn-waf-action', /^(?:challenge|captcha)$/i],
    // Seen on booking.com: HTTP 202 without the header. Only the challenge
    // page calls these two functions; a normal page calls `getToken`.
    challengePage: [/AwsWafIntegration\.(?:saveReferrer|checkForceRefresh)/],
  },
  {
    vendor: 'DataDome',
    // Seen on leboncoin.fr, etsy.com and g2.com, HTTP 403: `x-dd-b`, the
    // `datadome` cookie, and a page that loads its script from this host.
    challengePage: [/captcha-delivery\.com/i],
    blockHeaders: [['x-dd-b', ANY_VALUE]],
    blockCookies: ['datadome'],
  },
  {
    vendor: 'HUMAN Security',
    // Seen on zillow.com, HTTP 403: `x-px-blocked: 1` and the captcha page.
    // Seen on fiverr.com, HTTP 403: the `_pxhd` cookie and the captcha page.
    challengePage: [/px-captcha/i],
    blockHeaders: [['x-px-blocked', /^1$/]],
    blockCookies: ['_pxhd'],
  },
  {
    vendor: 'Akamai',
    // Seen on homedepot.com (`AkamaiGHost`) and zalando.nl (`AkamaiNetStorage`),
    // HTTP 403: the edge server wrote the response, not the site.
    blockHeaders: [['server', /^Akamai(?:GHost|NetStorage)/i]],
  },
];

/**
 * How much of a body is worth searching for a challenge signature.
 *
 * An interstitial is a few kilobytes and says so at the top; a body is capped
 * at `maxResponseBytes`, two megabytes by default. Scanning the rest buys
 * nothing and hands an attacker the difference.
 */
const CHALLENGE_SCAN_CHARS = 64 * 1024;

/**
 * A page with less text than this has no content of its own. The challenge
 * pages that the scanner received had from 0 to 600 characters of text.
 */
const THIN_PAGE_CHARS = 1_000;

const FORBIDDEN_STATUSES: ReadonlySet<number> = new Set([401, 403]);

function searchable(html: string): string {
  return html.length > CHALLENGE_SCAN_CHARS ? html.slice(0, CHALLENGE_SCAN_CHARS) : html;
}

function matchesAny(patterns: readonly RegExp[] | undefined, text: string): boolean {
  return patterns?.some((pattern) => pattern.test(text)) ?? false;
}

/** A challenge or block page of a known vendor, served in place of the real page. */
export function isChallengePage(html: string): boolean {
  const head = searchable(html);
  return BOT_PROTECTION.some(
    (entry) => matchesAny(entry.challengePage, head) || matchesAny(entry.blockPage, head),
  );
}

function cookieNames(response: HttpResponse): ReadonlySet<string> {
  const names = response.headers
    .text('set-cookie')
    .split('\n')
    .map((cookie) => cookie.split('=', 1)[0]?.trim() ?? '');
  return new Set(names);
}

/**
 * Classify the response for a page that the scanner asked for.
 *
 * @param textLength the visible text of the parsed page, in characters
 */
export function classifyAccess(response: HttpResponse, textLength: number): PageAccess {
  const { status, headers } = response;
  const head = searchable(response.body);
  const hasHeader = ([name, value]: readonly [string, RegExp]): boolean =>
    value.test(headers.text(name));

  const readsAsPage = response.ok && textLength >= THIN_PAGE_CHARS;
  const challenge = BOT_PROTECTION.find(
    (entry) =>
      (entry.challengeHeader !== undefined && hasHeader(entry.challengeHeader)) ||
      (!readsAsPage && matchesAny(entry.challengePage, head)),
  );
  if (challenge !== undefined) return { access: 'challenged', status, vendor: challenge.vendor };
  if (!FORBIDDEN_STATUSES.has(status)) return { access: 'ok', status, vendor: null };

  const cookies = cookieNames(response);
  const blocker = BOT_PROTECTION.find(
    (entry) =>
      (entry.blockHeaders?.some(hasHeader) ?? false) ||
      (entry.blockCookies?.some((name) => cookies.has(name)) ?? false) ||
      matchesAny(entry.blockPage, head),
  );
  return { access: 'forbidden', status, vendor: blocker?.vendor ?? null };
}

/** The block in words, for a warning, an evidence string or an error message. */
export function describeBlock(verdict: PageAccess): string {
  const vendor = verdict.vendor === null ? '' : `, ${verdict.vendor}`;
  return verdict.access === 'challenged'
    ? `a bot challenge (HTTP ${verdict.status}${vendor})`
    : `HTTP ${verdict.status}${verdict.vendor === null ? '' : ` (${verdict.vendor})`}`;
}
