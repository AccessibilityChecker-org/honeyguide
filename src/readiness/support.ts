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

import SwaggerParser from '@apidevtools/swagger-parser';
import robotsParser from 'robots-parser';

import { errorMessage } from '../errors.js';
import { HtmlDocument } from '../html/document.js';
import type { HtmlElement } from '../html/document.js';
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
import type {
  JsonLdSummary,
  OpenApiSummary,
  ResourceKey,
  ResourceMap,
  ScanContext,
} from './types.js';
import { REQUIRED_FIELDS } from './required-fields.js';

/**
 * A parsed robots.txt, answering the one question the checks ask of it.
 *
 * Parsing and matching are `robots-parser`'s. Honeyguide carried its own for
 * a while and it was wrong five separate times — substring user-agent
 * matching, a bare `User-agent:` matching every bot, `Disallow: /*` not read
 * as the root, an empty `Allow:` overriding `Disallow: /`, and precedence by
 * order instead of by longest match. The library implements RFC 9309 and the
 * Google extensions (`*`, `$`); this wrapper only chooses the URL to ask about.
 *
 * User-agent lines match the crawler's product token exactly, case-insensitively:
 * `User-agent: GPTBot` names GPTBot, and `User-agent: Claude` names a crawler
 * called "Claude", not ClaudeBot. That is the library's (and RFC 9309's)
 * reading, and it replaces an earlier prefix rule of Honeyguide's own.
 */
export interface RobotsPolicy {
  /** Is this crawler disallowed from the site root? */
  isRootDisallowed(bot: string): boolean;
  /** Every `Sitemap:` URL the file declares. */
  sitemaps(): readonly string[];
}

/**
 * True when two URLs are on one site: the same host apart from a `www.` prefix,
 * on the same port. A change of scheme alone keeps the site.
 */
export function isSameSite(first: string, second: string): boolean {
  const [one, other] = [new URL(first), new URL(second)];
  const bare = (url: URL): string => url.hostname.replace(/^www\./, '');
  return bare(one) === bare(other) && one.port === other.port;
}

/** Parse a robots.txt body for the given origin. Never throws. */
export function parseRobots(body: string, origin = 'https://robots.invalid'): RobotsPolicy {
  const text = typeof body === 'string' ? body : '';
  const parsed = robotsParser(`${origin}/robots.txt`, text);
  const root = `${origin}/`;
  return {
    isRootDisallowed: (bot) => parsed.isDisallowed(root, bot) === true,
    sitemaps: () => parsed.getSitemaps(),
  };
}

// ---------------------------------------------------------------------------
// Response shape helpers
// ---------------------------------------------------------------------------

/**
 * A successful JSON response that actually says something.
 *
 * A catch-all route answering `200 {}` to every well-known path would otherwise
 * earn positive OAuth, MCP, A2A, agents.json and commerce findings at once. A
 * document has to carry at least one of the fields that make it useful before
 * it counts as discovery.
 *
 * @param requiredFields any one of these present and non-empty is enough.
 */
export function isUsefulJsonDocument(
  response: HttpResponse | undefined,
  requiredFields: readonly string[],
): boolean {
  const parsed = parseJsonBody(response);
  if (!isRecord(parsed)) return false;
  if (Object.keys(parsed).length === 0) return false;
  if (requiredFields.length === 0) return true;
  return requiredFields.some((field) => hasMeaningfulValue(parsed[field]));
}

/** Present, and not an empty string, array or object. */
export function hasMeaningfulValue(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === 'string') return value.trim() !== '';
  if (Array.isArray(value)) return value.length > 0;
  if (isRecord(value)) return Object.keys(value).length > 0;
  return true;
}

/** A response's body parsed as JSON, or `undefined`. Never throws. */
function parseJsonBody(response: HttpResponse | undefined): unknown {
  // A 404 with a JSON body is not a published document. Every well-known JSON
  // check reads through here, so without the `.ok` test a framework that
  // answers unknown paths with `{"name":"NotFoundError",...}` passes the MCP
  // manifest, agent card and agents.json checks: `name` is in three of the
  // required-field lists.
  if (response === undefined || !response.ok || response.body === '') return undefined;
  if (!/^\s*[[{]/.test(response.body)) return undefined;
  try {
    return JSON.parse(response.body);
  } catch {
    return undefined;
  }
}

/** How many leading comments to skip before deciding a body is not HTML. */
const MAX_LEADING_COMMENTS = 8;

/**
 * Does this body open as an HTML document?
 *
 * Skips a BOM and any leading comments and whitespace first. Matching the raw
 * prefix with `/^\s*(?:<!doctype html|<html)/i` was defeated by a nineteen-
 * character build-stamp comment above the doctype — routine output from build
 * tooling — and by `<!doctype  html>` or a newline inside the doctype, each of
 * which let a single-page app's catch-all shell be credited as a published
 * llms.txt, AGENTS.md or llms-full.txt.
 */
function opensAsHtml(body: string): boolean {
  let at = body.charCodeAt(0) === 0xfeff ? 1 : 0;
  for (let skipped = 0; skipped <= MAX_LEADING_COMMENTS; skipped += 1) {
    while (at < body.length && WHITESPACE_CHAR.test(body.charAt(at))) at += 1;
    if (!body.startsWith('<!--', at)) break;
    const close = body.indexOf('-->', at + 4);
    // An unterminated comment at the top of a document is not text either.
    if (close === -1) return true;
    at = close + 3;
  }
  const head = body.slice(at, at + 16).toLowerCase();
  return /^<!doctype\s/.test(head) || /^<html[\s>]/.test(head) || head === '<html';
}

const WHITESPACE_CHAR = /\s/;

/**
 * A text document rather than an app shell. Single-page apps answer every path
 * with their HTML, so `/llms.txt` returning 200 proves nothing on its own.
 */
export function looksLikeText(response: HttpResponse): boolean {
  if (response.body.length === 0) return false;
  if (opensAsHtml(response.body)) return false;

  // The declared type, which was sitting unused in the response. Only decisive
  // when the body opens with markup: a server that mislabels real markdown as
  // text/html should not cost the site the document.
  const declared = response.headers.text('content-type').toLowerCase();
  const isMarkup = response.body.trimStart().startsWith('<');
  return !(isMarkup && (declared.includes('html') || declared.includes('xml')));
}

/**
 * How a response's outcome should be written in evidence.
 *
 * `HttpResponse.status` is 0 when no HTTP response was ever received — a
 * timeout, a refused destination, an abandoned origin — and five checks
 * interpolated it raw, so a transport failure read as `no llms.txt (HTTP 0)`:
 * a sentence that looks like a server reply and names a status that does not
 * exist. One helper, so the sentinel cannot leak again from a sixth site.
 */
export function describeStatus(response: HttpResponse): string {
  if (response.status !== 0) return `HTTP ${response.status}`;
  const failure = response.failure;
  if (failure === null) return 'no response';
  return failure.kind === 'timeout' ? 'no response: timed out' : `no response: ${failure.kind}`;
}

// ---------------------------------------------------------------------------
// JSON-LD
// ---------------------------------------------------------------------------

const ORGANIZATION_TYPE = /^(?:Organization|OnlineStore|Corporation|LocalBusiness)$/i;

/**
 * How deep a JSON-LD graph is walked, and how many nodes are visited.
 *
 * This is a document a stranger's server returned. A recursive walk of a deeply
 * nested one exhausts the call stack, and an enormous one wastes the scan's
 * whole time budget, so the traversals below are iterative and bounded. Real
 * structured data is a handful of levels deep; anything past the cap is not
 * markup an agent would read either.
 */
const MAX_JSON_LD_DEPTH = 64;
const MAX_JSON_LD_NODES = 20_000;

interface JsonWalkFrame {
  readonly value: unknown;
  readonly depth: number;
}

/**
 * Depth-first walk over a parsed JSON value, bounded in depth and node count.
 * Yields every object encountered, arrays transparently flattened.
 */
function* walkJson(root: unknown): Generator<Readonly<Record<string, unknown>>> {
  const stack: JsonWalkFrame[] = [{ value: root, depth: 0 }];
  let visited = 0;

  while (stack.length > 0) {
    const frame = stack.pop();
    if (frame === undefined) break;
    if (frame.depth > MAX_JSON_LD_DEPTH) continue;
    visited += 1;
    if (visited > MAX_JSON_LD_NODES) return;

    const { value, depth } = frame;
    if (Array.isArray(value)) {
      for (let index = value.length - 1; index >= 0; index -= 1) {
        stack.push({ value: value[index], depth: depth + 1 });
      }
      continue;
    }
    if (!isRecord(value)) continue;

    yield value;
    const entries = Object.values(value);
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      const child = entries[index];
      if (child !== null && typeof child === 'object') {
        stack.push({ value: child, depth: depth + 1 });
      }
    }
  }
}

/** Every `@type` named anywhere in the graph. */
function collectTypes(node: unknown, into: Set<string>): void {
  for (const record of walkJson(node)) {
    const declared = record['@type'];
    for (const type of Array.isArray(declared) ? declared : [declared]) {
      if (typeof type === 'string') into.add(type);
    }
  }
}

/** The first node in the graph whose `@type` matches. */
function findNodeOfType(node: unknown, pattern: RegExp): Readonly<Record<string, unknown>> | null {
  for (const record of walkJson(node)) {
    const declared = record['@type'];
    const types = Array.isArray(declared) ? declared : [declared];
    if (types.some((type) => typeof type === 'string' && pattern.test(type))) return record;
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
    if (!hasDateModified && hasPlausibleDateDeep(parsed, 'dateModified')) hasDateModified = true;
  }
  return { blocks: blocks.length, types, invalid, organization, hasDateModified };
}

/**
 * Does any node carry `key` with a value that is a plausible date?
 *
 * `dateModified: ""`, `dateModified: null` and `dateModified: "TBD"` all have
 * the key; none of them says when the page changed.
 */
export function hasPlausibleDateDeep(node: unknown, key: string): boolean {
  for (const record of walkJson(node)) {
    const value = record[key];
    if (typeof value !== 'string' || !/\d{4}/.test(value)) continue;
    const parsed = Date.parse(value);
    if (Number.isNaN(parsed)) continue;
    const year = new Date(parsed).getUTCFullYear();
    if (year >= 1995 && year <= new Date().getUTCFullYear() + 1) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// OpenAPI
// ---------------------------------------------------------------------------

const HTTP_METHODS = ['get', 'post', 'put', 'patch', 'delete', 'head', 'options'] as const;

/** The fixed paths an OpenAPI document is looked for at, in the order they are tried. */
export const OPENAPI_KEYS: readonly ResourceKey[] = [
  'openapi',
  'openapiWellKnown',
  'openapiYaml',
  'swagger',
  'apiDocs',
];

/**
 * Every response that may hold the site's OpenAPI document, in the order they
 * are tried. The `Link` targets go first: the site declared them, while the
 * fixed paths are only conventions.
 */
export function openApiResponses(
  resources: ResourceMap,
  linked: readonly HttpResponse[],
): HttpResponse[] {
  return [...linked, ...OPENAPI_KEYS.map((key) => resources[key])];
}

/** The responses that can hold the OpenAPI document of the scanned site. */
export function openApiCandidates(context: ScanContext): HttpResponse[] {
  return openApiResponses(context.resources, context.linkedApiDescriptions);
}

export function startsAsJsonObject(body: string): boolean {
  return /^\s*\{/.test(body);
}

function startsAsMarkup(body: string): boolean {
  return /^\s*</.test(body);
}

/** The version key of a YAML document: a key of the top mapping, which starts a line. */
const YAML_VERSION_KEY = /^["']?(?:openapi|swagger)["']?[ \t]*:/m;

/**
 * True when a body looks like an OpenAPI or Swagger document at all.
 *
 * A document with sorted keys has megabytes of `components` before the version
 * key. An HTML page that answers every path can name the key.
 */
export function looksLikeOpenApi(response: HttpResponse): boolean {
  if (!response.ok) return false;
  const { body } = response;
  if (startsAsJsonObject(body)) return /"(?:openapi|swagger)"/.test(body);
  return !startsAsMarkup(body) && YAML_VERSION_KEY.test(body);
}

/**
 * True when the byte cap cut the body at an OpenAPI path, and the body is not
 * an HTML page.
 */
export function isCutOpenApi(response: HttpResponse): boolean {
  return response.ok && response.truncated && !startsAsMarkup(response.body);
}

/**
 * True when the part of a cut body that arrived is the start of an OpenAPI
 * document: it names the version key, or it is a JSON object that the server
 * sent as JSON. A document with sorted keys has the version key after the cap.
 */
export function isCutOpenApiDocument(response: HttpResponse): boolean {
  if (!response.ok || !response.truncated) return false;
  if (looksLikeOpenApi(response)) return true;
  return startsAsJsonObject(response.body) && /json/i.test(response.headers.text('content-type'));
}

/**
 * Parse an OpenAPI document into the quality stats the checks report on.
 *
 * Every level walks through a validating accessor, because this is a document
 * a stranger's server returned: `paths` may be a string, an operation may be a
 * number, and `securitySchemes` may be an array.
 */
/**
 * The time that the library has to resolve the references of one document.
 *
 * The library reads a value again for each `$ref` that reaches it. A chain of
 * 20 schemas with two references each to the next schema held the scan for 7
 * seconds, and each schema more doubles that time. No deadline can stop
 * synchronous code. Of 8 public documents, the largest (14 MB) resolves in
 * 1.6 seconds, and the largest below 2 MiB in 0.3 seconds.
 */
const RESOLVE_TIMEOUT_MS = 3_000;

/**
 * Options that keep a stranger's document from reaching anything.
 *
 * A `$ref` may point at any URL or file path, and a dereferencer follows them
 * by default: a spec published by the site under scan could point the scanner
 * at a cloud metadata address, or at a file on the machine running it. Only
 * references inside the document itself are followed; the rest are left as
 * they are, and a response behind one is simply not credited as typed.
 */
const OFFLINE_PARSE = {
  resolve: { external: false, file: false, http: false },
  dereference: { circular: 'ignore' },
  timeoutMs: RESOLVE_TIMEOUT_MS,
} as const;

/** True for the error of the library when `timeoutMs` ends the resolution. */
function isResolveTimeout(error: unknown): boolean {
  return error instanceof Error && error.name === 'TimeoutError';
}

const TOO_MANY_VALUES = 'its references resolve to more values than the scanner validates';

/** A 3.x version after 3.1, for which the library has no schema. */
const LATER_MINOR_VERSION = /^3\.(?:[2-9]|\d{2,})\.\d+$/;
const RESOLVABLE_VERSION = '3.1.2';

/** Selects the YAML parser of the library by its extension. No code reads the URL. */
const YAML_DOCUMENT_URL = 'https://document.invalid/openapi.yaml';

/**
 * Parse a YAML document with the parser that swagger-parser has.
 *
 * The library takes a URL, not text, so a resolver gives it the body. The
 * parser stops at a depth of 100. A validator walks an aliased value once per
 * alias, so a document with more values than characters is refused: only
 * aliases, or a cycle of them, can make one.
 */
async function parseYamlObject(body: string): Promise<Readonly<Record<string, unknown>> | null> {
  const parser = new SwaggerParser();
  try {
    await parser.parse(YAML_DOCUMENT_URL, {
      resolve: { ...OFFLINE_PARSE.resolve, body: { order: 1, canRead: true, read: () => body } },
    });
  } catch {
    // `parse` also rejects a version that it does not know and a document
    // with no `paths`. `api` has the document then, and `validateDocument`
    // names the problem. After a YAML error, `api` is null.
  }
  const document = asRecord(parser.api);
  if (document === undefined || hasMoreValuesThan(document, body.length)) return null;
  return document;
}

function hasMoreValuesThan(root: object, limit: number): boolean {
  let count = 0;
  const pending: object[] = [root];
  for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
    for (const value of Object.values(node) as unknown[]) {
      count += 1;
      if (count > limit) return true;
      if (typeof value === 'object' && value !== null) pending.push(value);
    }
  }
  return false;
}

/**
 * Where the schema says that the items of a list are unique, the validator
 * compares each object of the list with each other object. A list of 16,000
 * parameters held the scan for 12 seconds, and a document of 2 MiB has room
 * for a longer list. The limit is one list of 3,162 objects. Of 8 public
 * documents, the largest count is 85,000.
 */
const MAX_OBJECT_PAIRS = 10_000_000;

const LIST_TOO_LONG = 'a list of objects is longer than the scanner validates';

/**
 * Why the validator must not read this document, or null.
 *
 * The lists are counted after the references resolve, because the validator
 * reads a list again for each `$ref` that names it.
 */
async function costProblem(source: Readonly<Record<string, unknown>>): Promise<string | null> {
  let resolved: unknown;
  try {
    resolved = await SwaggerParser.dereference(structuredClone(source) as never, OFFLINE_PARSE);
  } catch (error) {
    // `validateDocument` names each other problem of the document.
    return isResolveTimeout(error) ? TOO_MANY_VALUES : null;
  }
  let pairs = 0;
  const pending: unknown[] = [resolved];
  for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
    const objects = Object.values(node as object).filter(
      (value) => typeof value === 'object' && value !== null,
    );
    if (Array.isArray(node)) pairs += objects.length ** 2;
    if (pairs > MAX_OBJECT_PAIRS) return LIST_TOO_LONG;
    for (const value of objects) pending.push(value);
  }
  return null;
}

interface ValidatedDocument {
  /** The document with its references resolved, where the library resolved them. */
  readonly result: unknown;
  readonly validationProblem: string | null;
  readonly unvalidatedVersion: string | null;
}

/**
 * OpenAPI 3.1 and later permit `components` with no `paths`. The library
 * accepts a document with no `paths` only when it has `webhooks`.
 */
function needsWebhooks(spec: Readonly<Record<string, unknown>>): boolean {
  return (
    spec['paths'] === undefined &&
    spec['webhooks'] === undefined &&
    asRecord(spec['components']) !== undefined
  );
}

/** The validated document, or the document as written when the validator must not read it. */
async function validateWithinLimits(
  spec: Readonly<Record<string, unknown>>,
): Promise<ValidatedDocument> {
  const source = needsWebhooks(spec) ? { ...spec, webhooks: {} } : spec;
  const tooCostly = await costProblem(source);
  if (tooCostly === null) return validateDocument(spec, source);
  return { result: spec, validationProblem: tooCostly, unvalidatedVersion: null };
}

async function validateDocument(
  spec: Readonly<Record<string, unknown>>,
  source: Readonly<Record<string, unknown>>,
): Promise<ValidatedDocument> {
  const version = asString(spec['openapi']) ?? '';
  // The library types its result as an OpenAPI document; the checks read it
  // as the untrusted record it still is, so the value is re-checked, not cast.
  try {
    const result: unknown = await SwaggerParser.validate(
      structuredClone(source) as never,
      OFFLINE_PARSE,
    );
    return { result, validationProblem: null, unvalidatedVersion: null };
  } catch (error) {
    if (isResolveTimeout(error)) {
      return { result: spec, validationProblem: TOO_MANY_VALUES, unvalidatedVersion: null };
    }
    // The library refuses to resolve the references of a later 3.x version.
    // A `$ref` resolves the same way in each 3.x version.
    const later = LATER_MINOR_VERSION.test(version);
    const resolvable = later ? { ...source, openapi: RESOLVABLE_VERSION } : source;
    let result: unknown;
    try {
      result = await SwaggerParser.dereference(structuredClone(resolvable) as never, OFFLINE_PARSE);
    } catch {
      // A reference that points nowhere stops dereferencing, but the document
      // is still a published spec: summarise what was written, with every
      // `$ref` left bare and therefore uncredited.
      result = spec;
    }
    return {
      result,
      validationProblem: later ? null : describeValidationError(error),
      unvalidatedVersion: later ? version : null,
    };
  }
}

/**
 * Parse an OpenAPI document into the quality stats the checks report on.
 *
 * Validation and `$ref` resolution are swagger-parser's -- the reference
 * implementation, validating against the official schemas for Swagger 2.0 and
 * OpenAPI 3.0/3.1. Honeyguide used to walk the document itself, resolving one
 * hop of local references by hand, and every review found another case it got
 * wrong: a pointer to nothing counted as a typed error, a duplicated
 * operationId went unnoticed, `paths` as a string was read as an object. A
 * document that fails validation is still a published spec, so it is still
 * summarised; the first validation problem travels with the summary and the
 * quality check reports it.
 */
export async function parseOpenApi(
  response: HttpResponse | undefined,
): Promise<OpenApiSummary | null> {
  if (response === undefined || !looksLikeOpenApi(response)) return null;
  const spec = startsAsJsonObject(response.body)
    ? parseJsonObject(response.body)
    : await parseYamlObject(response.body);
  if (spec === null) return null;

  const { result, validationProblem, unvalidatedVersion } = await validateWithinLimits(spec);
  const document = asRecord(result);
  if (document === undefined) return null;

  const operations: Readonly<Record<string, unknown>>[] = [];
  for (const pathItem of recordValues(document['paths'])) {
    const item = asRecord(pathItem);
    if (item === undefined) continue;
    for (const method of HTTP_METHODS) {
      const operation = asRecord(item[method]);
      if (operation !== undefined) operations.push(operation);
    }
  }

  const percent = (count: number): number =>
    operations.length === 0 ? 0 : Math.round((count / operations.length) * 100);

  const operationIds = operations
    .map((operation) => asString(operation['operationId']) ?? '')
    .filter((id) => id !== '');
  const described = operations.filter((operation) => {
    const text = asString(operation['description']) ?? asString(operation['summary']) ?? '';
    return text.length >= 10;
  }).length;
  const withTypedErrors = operations.filter(hasTypedErrorResponse).length;

  return {
    operationCount: operations.length,
    operationIdPercent: percent(operationIds.length),
    duplicateOperationIds: findDuplicates(operationIds),
    describedPercent: percent(described),
    typedErrorPercent: percent(withTypedErrors),
    scopes: collectOAuthScopes(document),
    validationProblem,
    unvalidatedVersion,
  };
}

/** The first thing the validator objected to, in one line. */
function describeValidationError(error: unknown): string {
  const details = (error as { details?: unknown }).details;
  if (Array.isArray(details) && details.length > 0) {
    const first = asRecord(details[0]);
    const where = asString(first?.['instancePath']) ?? '';
    const what = asString(first?.['message']) ?? '';
    if (what !== '') return `${where === '' ? 'document' : where} ${what}`.trim();
  }
  return errorMessage(error).split('\n')[0] ?? 'invalid OpenAPI document';
}

/** Ids that appear more than once, in first-seen order. */
function findDuplicates(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const duplicated = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) duplicated.add(value);
    else seen.add(value);
  }
  return [...duplicated];
}

/**
 * Does the operation declare a body schema for any 4xx/5xx response?
 *
 * The document is dereferenced by the time this runs, so a response that was a
 * local `$ref` is the response object itself, and one that pointed outside the
 * document is still a bare `$ref` -- and is not credited, because nothing was
 * fetched to know what it says.
 */
function hasTypedErrorResponse(operation: Readonly<Record<string, unknown>>): boolean {
  const responses = asRecord(operation['responses']);
  if (responses === undefined) return false;
  for (const [code, value] of Object.entries(responses)) {
    if (!/^[45]/.test(code)) continue;
    const content = asRecord(asRecord(value)?.['content']);
    if (content === undefined) continue;
    for (const media of Object.values(content)) {
      const schema = asRecord(media)?.['schema'];
      if (asRecord(schema) !== undefined || typeof schema === 'boolean') return true;
    }
  }
  return false;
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

/**
 * Normalised page text, for telling one page from another.
 *
 * A site that answers every URL with its homepage would otherwise "have" every
 * page anyone asks about. Two thousand characters is enough to distinguish
 * real pages and cheap to compare.
 */
export function normalisedText(response: HttpResponse): string {
  return pageDocument(response).mainText.slice(0, 2000);
}

const parsedPages = new WeakMap<HttpResponse, HtmlDocument>();

/**
 * The parsed body of a response, parsed on the first call only. Several checks
 * read the same page, and a body can be megabytes.
 */
export function pageDocument(response: HttpResponse): HtmlDocument {
  let document = parsedPages.get(response);
  if (document === undefined) {
    document = HtmlDocument.parse(response.body);
    parsedPages.set(response, document);
  }
  return document;
}

/** The parsed body of a page that answered, and an empty document for one that did not. */
export function okDocument(response: HttpResponse): HtmlDocument {
  return response.ok ? pageDocument(response) : HtmlDocument.parse('');
}

/**
 * Is this 200 actually the site's catch-all rather than the page asked for?
 *
 * Whatever the site returns for a path that certainly does not exist is its
 * fallback, and a page matching it is that fallback. Without this, a catch-all
 * site was credited with "/pricing page with real content" and "/cart renders
 * server-side" in the same report that flagged its soft 404 and refused to
 * credit its about page — three answers to one question.
 */
export function isCatchAllPage(context: ScanContext, response: HttpResponse): boolean {
  if (!response.ok) return false;
  const body = normalisedText(response);
  for (const missing of [context.notFound, context.typedNotFound]) {
    if (missing.ok && body === normalisedText(missing)) return true;
  }
  return body === normalisedText(context.originHome);
}

/**
 * The least main-content text a trust page needs before it counts as real.
 *
 * The count covers only the page's own copy (`<main>`, or the body without
 * header, nav, footer and aside), because a shared menu makes all pages look
 * alike. A real contact page is a few hundred characters of address, hours
 * and email.
 */
export const TRUST_PAGE_MIN_CHARS = 200;

// ---------------------------------------------------------------------------
// Platform-provided agent surfaces
// ---------------------------------------------------------------------------

/** What a storefront platform declares inline about its MCP/WebMCP support. */
export interface StorefrontMcp {
  readonly platform: 'Shopify';
  /** The JSON-RPC endpoint the storefront names, when it names one. */
  readonly endpoint: string | null;
  /** Tool names the storefront declares for its WebMCP adapter to register. */
  readonly tools: readonly string[];
}

const SHOPIFY_MCP_ENABLED = /window\.Shopify\.MCP\.enabled\s*=\s*true\b/;
const SHOPIFY_MCP_ENDPOINT = /window\.Shopify\.MCP\.mcpEndpoint\s*=\s*"((?:[^"\\]|\\.)*)"/;
const SHOPIFY_MCP_TOOLS = /window\.Shopify\.MCP\.tools\s*=\s*(\[)/;

/**
 * Shopify switches WebMCP on for every storefront by writing an inline
 * `window.Shopify.MCP = { enabled, mcpEndpoint, tools }` block and a bootstrap
 * that loads its adapter, which registers those tools at runtime. The
 * registration itself is invisible to a fetch-based scan, but the declaration
 * is plain markup, and a scan that ignored it told every Shopify merchant they
 * had no WebMCP when the article they were reading said it was already on.
 *
 * Read strictly: the exact property writes, the endpoint as a JSON string, and
 * the tools as a JSON array that parses. A theme that merely mentions
 * `Shopify.MCP` in prose declares nothing.
 */
export function storefrontMcp(context: ScanContext): StorefrontMcp | null {
  for (const body of context.document.inlineScriptBodies()) {
    if (!SHOPIFY_MCP_ENABLED.test(body)) continue;
    const endpointMatch = SHOPIFY_MCP_ENDPOINT.exec(body);
    const endpoint = endpointMatch === null ? null : unescapeJsonString(endpointMatch[1] ?? '');
    return { platform: 'Shopify', endpoint, tools: declaredToolNames(body) };
  }
  return null;
}

function unescapeJsonString(escaped: string): string | null {
  try {
    const value: unknown = JSON.parse(`"${escaped}"`);
    if (typeof value !== 'string') return null;
    return /^https?:\/\//.test(value) ? value : null;
  } catch {
    return null;
  }
}

/** The `tools = [...]` array, parsed as JSON from its opening bracket to the matching close. */
function declaredToolNames(body: string): string[] {
  const match = SHOPIFY_MCP_TOOLS.exec(body);
  if (match === null) return [];
  const start = match.index + match[0].length - 1;
  const end = matchingBracket(body, start);
  if (end === -1) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(body.slice(start, end + 1));
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return parsed
    .map((tool) => (isRecord(tool) ? tool['name'] : undefined))
    .filter((name): name is string => typeof name === 'string' && name !== '');
}

/** Index of the `]` closing the array that opens at `start`, honouring JSON strings. */
function matchingBracket(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  for (let index = start; index < text.length && index < start + 1_000_000; index += 1) {
    const char = text.charAt(index);
    if (inString) {
      if (char === '\\') index += 1;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === '[' || char === '{') depth += 1;
    else if (char === ']' || char === '}') {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

// ---------------------------------------------------------------------------
// Surface detection
// ---------------------------------------------------------------------------

const API_PROSE = /\b(?:api reference|api docs|developer docs|rest api|graphql)\b/i;
const API_LINK_PATH = /(?:\/docs\/api|\/api\/docs)/i;

/**
 * An llms.txt line that points at an API, rather than one that mentions the word.
 *
 * `\bapi\b` matched "No public api yet." and turned four protocol checks from
 * `na` into `fail`, which then told a bakery to publish an OpenAPI document.
 * These require the shape of a reference: a heading, a link, or a named
 * artefact — not the noun on its own.
 */
const LLMS_API_HEADING = /^[ \t]*#{1,6}[ \t].*\bapi\b/i;
const LLMS_API_TERM = /\b(?:openapi|graphql|rest api|api reference|api docs|api endpoint)\b/i;
const API_WORD = /\bapi\b/i;

/**
 * Does a markdown link target on this line point at an API?
 *
 * The link target is sliced out and tested on its own rather than matched with
 * `/\]\([^)\n]{0,2048}\bapi\b/`. A bounded negated class followed by a literal
 * the class can also match is the backtracking shape this codebase keeps
 * reinventing: `](` repeated cost 320ms over 150 KB, and the regex property test
 * caught it where five reviews had not.
 */
function linkTargetMentionsApi(line: string): boolean {
  let at = 0;
  for (;;) {
    at = line.indexOf('](', at);
    if (at === -1) return false;
    const close = line.indexOf(')', at + 2);
    // Bounded whether or not the target is closed, and the cursor advances
    // PAST it rather than by two. An unbounded slice per `](` was quadratic in
    // both time and allocation: on 150 KB of `](` the scan took 1149ms where
    // the regex it replaced took 382ms, so the fix for a ReDoS was three times
    // slower than the ReDoS. Applying the bound only to the unclosed case left
    // it inert on every real link, and the comment claiming otherwise stood
    // for a pass.
    const limit = at + 2 + MAX_LINK_TARGET;
    const end = Math.min(close === -1 ? line.length : close, limit);
    if (API_WORD.test(line.slice(at + 2, end))) return true;
    at = Math.max(at + 2, close === -1 ? end : close + 1);
  }
}

/** The longest link target worth reading. Real ones are a fraction of this. */
const MAX_LINK_TARGET = 2048;

/**
 * Deliberately line-by-line rather than one multi-line pattern.
 *
 * `(?:^|\n)\s*#{1,6}` looks harmless and is quadratic: `\s` matches `\n`, so
 * from every newline the engine runs to the end of the whitespace run and then
 * backtracks one character at a time. 64 KiB of blank lines in a
 * site-controlled `llms.txt` cost seconds of blocked event loop. Anchoring each
 * line with `^[ \t]*` keeps the whitespace run out of the pattern entirely.
 */
function mentionsApiSurface(body: string): boolean {
  if (LLMS_API_TERM.test(body)) return true;
  for (const line of body.split('\n')) {
    if (LLMS_API_HEADING.test(line) || linkTargetMentionsApi(line)) return true;
  }
  return false;
}

/** Does this site expose an API at all? Drives which protocol checks apply. */
export function hasApiSurface(context: ScanContext): boolean {
  if (context.openapi !== null) return true;
  const { resources } = context;
  if (openApiCandidates(context).some(looksLikeOpenApi)) return true;
  if (openApiCandidates(context).some(isCutOpenApiDocument)) return true;
  // `{}` at a well-known path is a catch-all answering JSON, not an API. Each
  // document has to carry at least one of the fields its specification names.
  if (
    isUsefulJsonDocument(resources.apiCatalog, REQUIRED_FIELDS.apiCatalog) ||
    isUsefulJsonDocument(
      resources.oauthProtectedResource,
      REQUIRED_FIELDS.oauthProtectedResource,
    ) ||
    isUsefulJsonDocument(
      resources.oauthAuthorizationServer,
      REQUIRED_FIELDS.oauthAuthorizationServer,
    )
  ) {
    return true;
  }
  // `looksLikeText` because a single-page app answers /llms.txt with its own
  // HTML shell, and an `href="https://api.example.com"` in that shell is not a
  // claim the site makes about having an API.
  const { llms } = resources;
  if (llms.ok && looksLikeText(llms) && mentionsApiSurface(llms.body)) return true;
  return linksShowApi(context);
}

function linksShowApi(context: ScanContext): boolean {
  const hrefs = context.document.links();
  if (hrefs.length === 0) return false;
  // Relative links resolve against the page itself, which may sit below a redirect.
  const links = hrefs.flatMap((link) => {
    try {
      return [new URL(link.href, context.page.url)];
    } catch {
      return [];
    }
  });
  // A `developer.` or `api.` host counts only below the host where the homepage
  // landed, without `www.`. Without a public-suffix list, a parent such as `co.uk`
  // is not safe, so a sibling of `blog.example.com` does not count.
  const site = siteDomain(new URL(context.finalOrigin).hostname);
  const isSiteSubdomain = (url: URL, prefix: RegExp): boolean => {
    const host = withoutTrailingDot(url.hostname);
    return prefix.test(host) && host.endsWith(`.${site}`);
  };
  if (
    links.some((url) => API_LINK_PATH.test(url.pathname) || isSiteSubdomain(url, /^developers?\./i))
  ) {
    return true;
  }
  // A documentation site such as MDN says "API reference" about APIs it does
  // not serve, so the prose counts only next to a link to an API document.
  return (
    API_PROSE.test(context.text) &&
    links.some((url) => API_DOCUMENT_PATH.test(url.pathname) || isSiteSubdomain(url, /^api\./i))
  );
}

const withoutTrailingDot = (host: string): string => host.replace(/\.$/, '');

const siteDomain = (host: string): string => withoutTrailingDot(host).replace(/^www\./, '');

// A bare `graphql` or `swagger` segment deeper in a path is often a tag or a
// category page about that word, so it counts only at the root or under `/api`.
const API_DOCUMENT_PATH =
  /\/(?:openapi|swagger)\.(?:json|ya?ml)$|\/(?:api-reference|api-docs|redoc)(?:\/|$)|^(?:\/api)?\/(?:openapi|swagger|graphql|graphiql)\/?$/i;

const PURCHASE_PATHS: ReadonlySet<string> = new Set(['/cart', '/checkout']);
const ADD_TO_CART = /add to (?:cart|bag)/i;
const PURCHASE_INTENT = /\b(?:add to cart|buy now|shop now)\b/i;

/**
 * Does this site sell something? A link to `/payments/checkout` is a marketing
 * page, not a store, so a purchase path has to be at the root of the site.
 */
export function looksLikeCommerce(context: ScanContext): boolean {
  const { resources } = context;
  if (
    isUsefulJsonDocument(resources.ucp, REQUIRED_FIELDS.ucp) ||
    isUsefulJsonDocument(resources.acp, REQUIRED_FIELDS.acp)
  ) {
    return true;
  }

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
