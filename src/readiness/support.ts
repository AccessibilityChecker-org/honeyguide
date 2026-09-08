/**
 * Shared helpers for the readiness checks.
 *
 * Everything that reads HTML now goes through the parser in `src/html`, not
 * through regular expressions. What is left here is genuinely line-oriented
 * (robots.txt), genuinely JSON (JSON-LD, OpenAPI) or a signature match against
 * body text (bot-challenge pages), and each is validated rather than assumed:
 * a spec whose `paths` is a string, or a security scheme that is a number, is
 * remote input and must not throw.
 */

import type { HtmlDocument, HtmlElement } from '../html/document.js';
import type { HttpResponse } from '../net/http-client.js';
import {
  asRecord,
  asString,
  isRecord,
  parseJsonObject,
  recordKeys,
  recordValues,
  stringsOf,
} from '../validate.js';
import type { JsonLdSummary, OpenApiSummary, ScanContext } from './types.js';

/** AI user agents whose robots.txt treatment is evaluated. */
export const AI_BOTS: readonly string[] = [
  'GPTBot',
  'ChatGPT-User',
  'OAI-SearchBot',
  'Google-Extended',
  'PerplexityBot',
  'Perplexity-User',
  'ClaudeBot',
  'Claude-User',
  'Claude-SearchBot',
  'anthropic-ai',
  'CCBot',
  'Bytespider',
  'Applebot-Extended',
  'Amazonbot',
  'meta-externalagent',
  'DuckAssistBot',
];

// ---------------------------------------------------------------------------
// robots.txt
// ---------------------------------------------------------------------------

export interface RobotsRule {
  readonly type: 'allow' | 'disallow';
  readonly path: string;
}

export interface RobotsGroup {
  readonly agents: string[];
  readonly rules: RobotsRule[];
}

const ROBOTS_DIRECTIVE = /^(user-agent|disallow|allow)\s*:\s*(.*)$/i;

/** Parse robots.txt into user-agent groups. A malformed file yields fewer groups. */
export function parseRobots(body: string): RobotsGroup[] {
  const groups: RobotsGroup[] = [];
  let current: RobotsGroup | null = null;

  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    const match = ROBOTS_DIRECTIVE.exec(line);
    if (match === null) continue;
    const directive = (match[1] ?? '').toLowerCase();
    const value = (match[2] ?? '').trim();

    if (directive === 'user-agent') {
      // Consecutive User-agent lines share one group; a rule starts a new one.
      if (current === null || current.rules.length > 0) {
        current = { agents: [], rules: [] };
        groups.push(current);
      }
      current.agents.push(value.toLowerCase());
    } else if (current !== null) {
      current.rules.push({ type: directive === 'allow' ? 'allow' : 'disallow', path: value });
    }
  }
  return groups;
}

/** Is `bot` disallowed from the site root, per its most specific matching group? */
export function isRootDisallowed(groups: readonly RobotsGroup[], bot: string): boolean {
  const name = bot.toLowerCase();
  const specific = groups.find((group) =>
    group.agents.some((agent) => agent !== '*' && name.includes(agent)),
  );
  const group = specific ?? groups.find((candidate) => candidate.agents.includes('*'));
  if (group === undefined) return false;

  const disallowAll = group.rules.some((rule) => rule.type === 'disallow' && rule.path === '/');
  const allowAll = group.rules.some(
    (rule) => rule.type === 'allow' && (rule.path === '/' || rule.path === ''),
  );
  return disallowAll && !allowAll;
}

// ---------------------------------------------------------------------------
// Response shape helpers
// ---------------------------------------------------------------------------

/** A successful response whose body parses as JSON. */
export function isJsonResponse(response: HttpResponse | undefined): boolean {
  if (response?.ok !== true) return false;
  return parseJsonBody(response) !== undefined;
}

/** A response's body parsed as JSON, or `undefined`. Never throws. */
export function parseJsonBody(response: HttpResponse | undefined): unknown {
  if (response === undefined || response.body === '') return undefined;
  if (!/^\s*[[{]/.test(response.body)) return undefined;
  try {
    return JSON.parse(response.body);
  } catch {
    return undefined;
  }
}

/**
 * A text document rather than an app shell. Single-page apps answer every path
 * with their HTML, so `/llms.txt` returning 200 proves nothing on its own.
 */
export function looksLikeText(response: HttpResponse): boolean {
  return response.body.length > 0 && !/^\s*(?:<!doctype html|<html)/i.test(response.body);
}

const CHALLENGE_SIGNATURES = [
  /cf-browser-verification/i,
  /_cf_chl_opt/i,
  /Just a moment\.\.\./i,
  /Checking your browser/i,
  /px-captcha/i,
  /Access denied \| .* used Cloudflare/i,
];

/** A bot-challenge interstitial served instead of the real page. */
export function isChallengePage(html: string): boolean {
  return CHALLENGE_SIGNATURES.some((signature) => signature.test(html));
}

/** The first response that succeeded, else the first one given. */
export function firstOk(...responses: readonly HttpResponse[]): HttpResponse {
  const found = responses.find((response) => response.ok);
  const fallback = responses[0];
  if (found !== undefined) return found;
  if (fallback === undefined) throw new Error('firstOk requires at least one response');
  return fallback;
}

// ---------------------------------------------------------------------------
// JSON-LD
// ---------------------------------------------------------------------------

const ORGANIZATION_TYPE = /^(?:Organization|OnlineStore|Corporation|LocalBusiness)$/i;

export function collectTypes(node: unknown, into: Set<string>): void {
  if (Array.isArray(node)) {
    for (const entry of node) collectTypes(entry, into);
    return;
  }
  if (!isRecord(node)) return;

  const declared = node['@type'];
  for (const type of Array.isArray(declared) ? declared : [declared]) {
    if (typeof type === 'string') into.add(type);
  }
  for (const value of Object.values(node)) {
    if (value !== null && typeof value === 'object') collectTypes(value, into);
  }
}

export function findNodeOfType(
  node: unknown,
  pattern: RegExp,
): Readonly<Record<string, unknown>> | null {
  if (Array.isArray(node)) {
    for (const entry of node) {
      const hit = findNodeOfType(entry, pattern);
      if (hit !== null) return hit;
    }
    return null;
  }
  if (!isRecord(node)) return null;

  const declared = node['@type'];
  const types = Array.isArray(declared) ? declared : [declared];
  if (types.some((type) => typeof type === 'string' && pattern.test(type))) return node;

  for (const value of Object.values(node)) {
    if (value !== null && typeof value === 'object') {
      const hit = findNodeOfType(value, pattern);
      if (hit !== null) return hit;
    }
  }
  return null;
}

/** Summarise every JSON-LD block on a page. Unparseable blocks are counted, not thrown. */
export function summarizeJsonLd(document: HtmlDocument): JsonLdSummary {
  const types = new Set<string>();
  let invalid = 0;
  let organization: Readonly<Record<string, unknown>> | null = null;
  let hasDateModified = false;

  const blocks = document.jsonLdBlocks();
  for (const block of blocks) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(block);
    } catch {
      invalid += 1;
      continue;
    }
    collectTypes(parsed, types);
    organization ??= findNodeOfType(parsed, ORGANIZATION_TYPE);
    if (!hasDateModified && hasKeyDeep(parsed, 'dateModified')) hasDateModified = true;
  }
  return { blocks: blocks.length, types, invalid, organization, hasDateModified };
}

function hasKeyDeep(node: unknown, key: string): boolean {
  if (Array.isArray(node)) return node.some((entry) => hasKeyDeep(entry, key));
  if (!isRecord(node)) return false;
  if (Object.prototype.hasOwnProperty.call(node, key)) return true;
  return Object.values(node).some((value) => hasKeyDeep(value, key));
}

// ---------------------------------------------------------------------------
// OpenAPI
// ---------------------------------------------------------------------------

const HTTP_METHODS = ['get', 'post', 'put', 'patch', 'delete', 'head', 'options'] as const;

/** True when a body looks like an OpenAPI or Swagger document at all. */
export function looksLikeOpenApi(response: HttpResponse): boolean {
  return response.ok && /"openapi"|"swagger"/.test(response.body.slice(0, 2000));
}

/**
 * Parse an OpenAPI document into the quality stats the checks report on.
 *
 * Every level walks through a validating accessor, because this is a document
 * a stranger's server returned: `paths` may be a string, an operation may be a
 * number, and `securitySchemes` may be an array.
 */
export function parseOpenApi(response: HttpResponse | undefined): OpenApiSummary | null {
  if (response === undefined || !looksLikeOpenApi(response)) return null;
  const spec = parseJsonObject(response.body);
  if (spec === null) return null;

  const operations: Readonly<Record<string, unknown>>[] = [];
  for (const pathItem of recordValues(spec['paths'])) {
    const item = asRecord(pathItem);
    if (item === undefined) continue;
    for (const method of HTTP_METHODS) {
      const operation = asRecord(item[method]);
      if (operation !== undefined) operations.push(operation);
    }
  }

  const percent = (count: number): number =>
    operations.length === 0 ? 0 : Math.round((count / operations.length) * 100);

  const withOperationId = operations.filter(
    (operation) => (asString(operation['operationId']) ?? '') !== '',
  ).length;
  const described = operations.filter((operation) => {
    const text = asString(operation['description']) ?? asString(operation['summary']) ?? '';
    return text.length >= 10;
  }).length;
  const withTypedErrors = operations.filter((operation) =>
    recordKeys(operation['responses']).some((code) => /^[45]/.test(code)),
  ).length;

  return {
    operationCount: operations.length,
    operationIdPercent: percent(withOperationId),
    describedPercent: percent(described),
    typedErrorPercent: percent(withTypedErrors),
    scopes: collectOAuthScopes(spec),
  };
}

function collectOAuthScopes(spec: Readonly<Record<string, unknown>>): string[] {
  const scopes = new Set<string>();
  const schemes = asRecord(spec['components'])?.['securitySchemes'];
  for (const scheme of recordValues(schemes)) {
    for (const flow of recordValues(asRecord(scheme)?.['flows'])) {
      for (const scope of recordKeys(asRecord(flow)?.['scopes'])) scopes.add(scope);
    }
  }
  return [...scopes];
}

/** Scope names published in OAuth discovery metadata. */
export function scopesFromDiscovery(response: HttpResponse | undefined): string[] {
  const parsed = parseJsonBody(response);
  return isRecord(parsed) ? stringsOf(parsed['scopes_supported']) : [];
}

// ---------------------------------------------------------------------------
// Surface detection
// ---------------------------------------------------------------------------

const API_PROSE = /\b(?:api reference|api docs|developer docs|rest api|graphql)\b/i;
const API_LINK_PATH = /(?:\/docs\/api|\/api\/docs)/i;

/** Does this site expose an API at all? Drives which protocol checks apply. */
export function hasApiSurface(context: ScanContext): boolean {
  if (context.openapi !== null) return true;
  const { resources } = context;
  if (looksLikeOpenApi(resources.openapi) || looksLikeOpenApi(resources.openapiWellKnown)) {
    return true;
  }
  if (
    isJsonResponse(resources.apiCatalog) ||
    isJsonResponse(resources.oauthProtectedResource) ||
    isJsonResponse(resources.oauthAuthorizationServer)
  ) {
    return true;
  }
  if (API_PROSE.test(context.text)) return true;
  if (resources.llms.ok && /\bapi\b/i.test(resources.llms.body)) return true;
  return context.document
    .links()
    .some((link) => API_LINK_PATH.test(link.href) || /^https?:\/\/developers?\./i.test(link.href));
}

const PURCHASE_PATHS: ReadonlySet<string> = new Set(['/cart', '/checkout']);
const ADD_TO_CART = /add to (?:cart|bag)/i;
const PURCHASE_INTENT = /\b(?:add to cart|buy now|shop now)\b/i;

/**
 * Does this site sell something? A link to `/payments/checkout` is a marketing
 * page, not a store, so a purchase path has to be at the root of the site.
 */
export function looksLikeCommerce(context: ScanContext): boolean {
  const { resources } = context;
  if (isJsonResponse(resources.ucp) || isJsonResponse(resources.acp)) return true;

  const types = [...context.jsonLd.types];
  if (types.some((type) => /^OnlineStore$/i.test(type))) return true;

  if (ADD_TO_CART.test(context.text) || hasRootPurchaseLink(context)) return true;

  // Product plus Offer markup alone is common on SaaS sites, so it needs a
  // purchase path alongside it before it counts as commerce.
  const hasProduct = types.some((type) => /^(?:Product|AggregateOffer)$/i.test(type));
  const hasOffer = types.some((type) => /^Offer$/i.test(type));
  return hasProduct && hasOffer && PURCHASE_INTENT.test(context.text);
}

function hasRootPurchaseLink(context: ScanContext): boolean {
  return context.document.links().some((link) => {
    try {
      const url = new URL(link.href, `${context.finalOrigin}/`);
      return PURCHASE_PATHS.has(url.pathname.replace(/\/+$/, '').toLowerCase());
    } catch {
      return false;
    }
  });
}

/** A one-line description of a UCP profile for the evidence string. */
export function describeUcp(response: HttpResponse): string {
  const profile = parseJsonObject(response.body);
  if (profile === null) return 'UCP profile present (unparseable JSON)';
  const version =
    asString(asRecord(profile['ucp'])?.['version']) ?? asString(profile['version']) ?? '?';
  const capabilities: string[] = [];
  for (const service of recordValues(profile['services'])) {
    capabilities.push(...recordKeys(asRecord(service)?.['capabilities']));
  }
  const listed =
    capabilities.length === 0 ? '' : ` · capabilities: ${capabilities.slice(0, 4).join(', ')}`;
  return `UCP ${version}${listed}`;
}

// ---------------------------------------------------------------------------
// Misc
// ---------------------------------------------------------------------------

/** Elements carrying an attribute, excluding any inside a code-sample container. */
export function elementsWithAttribute(
  document: HtmlDocument,
  attribute: string,
  excludeCodeSamples: ReadonlySet<string>,
): HtmlElement[] {
  const found: HtmlElement[] = [];
  for (const element of document.allElements()) {
    if (!element.hasAttr(attribute)) continue;
    if (element.isWithin(excludeCodeSamples)) continue;
    found.push(element);
  }
  return found;
}

export function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function nowIso(): string {
  return new Date().toISOString();
}
