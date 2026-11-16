/** Shared helpers for the readiness checks. The input is remote, so no function throws on it. */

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
import { MAX_TOOLS_ARRAY_CHARS, PAGE_TEXT_SAMPLE_CHARS } from './limits.js';
import { isOrganizationType } from './organization-types.js';
import { REQUIRED_FIELDS } from './required-fields.js';

/**
 * A parsed robots.txt (`robots-parser`, RFC 9309). A User-agent line matches the product token of
 * the crawler exactly: `User-agent: Claude` does not name ClaudeBot.
 */
export interface RobotsPolicy {
  isRootDisallowed(bot: string): boolean;
  sitemaps(): readonly string[];
}

/** True when two URLs are on one site: the same host apart from `www.`, on the same port. */
export function isSameSite(first: string, second: string): boolean {
  const [one, other] = [new URL(first), new URL(second)];
  const bare = (url: URL): string => url.hostname.replace(/^www\./, '');
  return bare(one) === bare(other) && one.port === other.port;
}

export function parseRobots(body: string, origin = 'https://robots.invalid'): RobotsPolicy {
  const parsed = robotsParser(`${origin}/robots.txt`, body);
  const root = `${origin}/`;
  return {
    isRootDisallowed: (bot) => parsed.isDisallowed(root, bot) === true,
    sitemaps: () => parsed.getSitemaps(),
  };
}

/** A successful JSON response with one of the required fields: `200 {}` is not discovery. */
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

export function hasMeaningfulValue(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === 'string') return value.trim() !== '';
  if (Array.isArray(value)) return value.length > 0;
  if (isRecord(value)) return Object.keys(value).length > 0;
  return true;
}

function parseJsonBody(response: HttpResponse | undefined): unknown {
  // A framework can answer unknown paths with a 404 and `{"name":"NotFoundError",...}`.
  if (response === undefined || !response.ok || response.body === '') return undefined;
  if (!/^\s*[[{]/.test(response.body)) return undefined;
  try {
    return JSON.parse(response.body);
  } catch {
    return undefined;
  }
}

const MAX_LEADING_COMMENTS = 8;

/** Does this body open as an HTML document? Skips a BOM, leading comments and whitespace first. */
function opensAsHtml(body: string): boolean {
  let at = body.charCodeAt(0) === 0xfeff ? 1 : 0;
  for (let skipped = 0; skipped <= MAX_LEADING_COMMENTS; skipped += 1) {
    while (at < body.length && WHITESPACE_CHAR.test(body.charAt(at))) at += 1;
    if (!body.startsWith('<!--', at)) break;
    const close = body.indexOf('-->', at + 4);
    if (close === -1) return true;
    at = close + 3;
  }
  const head = body.slice(at, at + 16).toLowerCase();
  return /^<!doctype\s/.test(head) || /^<html[\s>]/.test(head) || head === '<html';
}

const WHITESPACE_CHAR = /\s/;

/** A text document, not an app shell: a single-page app answers each path with its HTML. */
export function looksLikeText(response: HttpResponse): boolean {
  if (response.body.length === 0) return false;
  if (opensAsHtml(response.body)) return false;

  // The declared type decides only when the body opens with markup: a server can label markdown as
  // text/html.
  const declared = response.headers.text('content-type').toLowerCase();
  const isMarkup = response.body.trimStart().startsWith('<');
  return !(isMarkup && (declared.includes('html') || declared.includes('xml')));
}

/** The outcome of a response for the evidence. A status of 0 means that no HTTP response came. */
export function describeStatus(response: HttpResponse): string {
  if (response.status !== 0) return `HTTP ${response.status}`;
  const failure = response.failure;
  if (failure === null) return 'no response';
  return failure.kind === 'timeout' ? 'no response: timed out' : `no response: ${failure.kind}`;
}

/** What a request got, as the end of a sentence: "answered HTTP 404" or "gave no response (timeout)". */
export function describeAnswer(response: HttpResponse): string {
  if (response.status !== 0) return `answered HTTP ${response.status}`;
  const kind = response.failure?.kind;
  return kind === undefined ? 'gave no response' : `gave no response (${kind})`;
}

/** The URL that the scanner requested and what it got, for an evidence text. */
export function describeResponse(response: HttpResponse): string {
  return `${response.requestedUrl} ${describeAnswer(response)}`;
}

/**
 * What a request for a document got, when the answer is not that document. A
 * site that answers each path with HTTP 200 gives a page, not the document.
 */
export function describeMissing(response: HttpResponse, document: string): string {
  if (!response.ok) return describeResponse(response);
  return `${describeResponse(response)} with a body that is not ${document}`;
}

/** The limits of a JSON-LD walk: a deep remote document can exhaust the stack or the time. */
const MAX_JSON_LD_DEPTH = 64;
const MAX_JSON_LD_NODES = 20_000;

interface JsonWalkFrame {
  readonly value: unknown;
  readonly depth: number;
}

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

function collectTypes(node: unknown, into: Set<string>): void {
  for (const record of walkJson(node)) {
    const declared = record['@type'];
    for (const type of Array.isArray(declared) ? declared : [declared]) {
      if (typeof type === 'string') into.add(type);
    }
  }
}

function findNodeOfType(
  node: unknown,
  matches: (type: string) => boolean,
): Readonly<Record<string, unknown>> | null {
  for (const record of walkJson(node)) {
    const declared = record['@type'];
    const types = Array.isArray(declared) ? declared : [declared];
    if (types.some((type) => typeof type === 'string' && matches(type))) return record;
  }
  return null;
}

/** Summarise each JSON-LD block on a page. A block that does not parse is counted. */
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
    organization ??= findNodeOfType(parsed, isOrganizationType);
    if (!hasDateModified && hasPlausibleDateDeep(parsed, 'dateModified')) hasDateModified = true;
  }
  return { blocks: blocks.length, types, invalid, organization, hasDateModified };
}

/** Does a node have `key` with a value that can be a date? `""`, `null` and `"TBD"` cannot. */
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

const HTTP_METHODS = ['get', 'post', 'put', 'patch', 'delete', 'head', 'options'] as const;

/** The fixed paths where the scanner looks for an OpenAPI document, in order. */
export const OPENAPI_KEYS: readonly ResourceKey[] = [
  'openapi',
  'openapiWellKnown',
  'openapiYaml',
  'swagger',
  'apiDocs',
];

/** Each response that can hold the OpenAPI document. The `Link` targets of the site go first. */
export function openApiResponses(
  resources: ResourceMap,
  linked: readonly HttpResponse[],
): HttpResponse[] {
  return [...linked, ...OPENAPI_KEYS.map((key) => resources[key])];
}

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
 * True when a body looks like an OpenAPI or Swagger document. A document with sorted keys has
 * megabytes of `components` before the version key.
 */
export function looksLikeOpenApi(response: HttpResponse): boolean {
  if (!response.ok) return false;
  const { body } = response;
  if (startsAsJsonObject(body)) return /"(?:openapi|swagger)"/.test(body);
  return !startsAsMarkup(body) && YAML_VERSION_KEY.test(body);
}

/** True when the byte cap cut the body at an OpenAPI path, and the body is not an HTML page. */
export function isCutOpenApi(response: HttpResponse): boolean {
  return response.ok && response.truncated && !startsAsMarkup(response.body);
}

/**
 * True when a cut body is the start of an OpenAPI document: it names the version key, or it is a
 * JSON object that the server sent as JSON.
 */
export function isCutOpenApiDocument(response: HttpResponse): boolean {
  if (!response.ok || !response.truncated) return false;
  if (looksLikeOpenApi(response)) return true;
  return startsAsJsonObject(response.body) && /json/i.test(response.headers.text('content-type'));
}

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
 * Options that keep the parser inside the document: by default the library follows a `$ref` to a
 * URL or a file path, such as a cloud metadata address.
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
const JSON_DOCUMENT_URL = 'https://document.invalid/openapi.json';

/**
 * Options that give the library the document as JSON text. The types of the library accept an
 * object only when it is a valid document, and this document is not validated yet.
 */
function offlineParseOf(document: Readonly<Record<string, unknown>>): SwaggerParser.Options {
  const text = JSON.stringify(document);
  return {
    ...OFFLINE_PARSE,
    resolve: { ...OFFLINE_PARSE.resolve, body: { order: 1, canRead: true, read: () => text } },
  };
}

/**
 * Parse a YAML document with the parser of swagger-parser, which takes a URL. A document with more
 * values than characters is refused: a validator walks an aliased value for each alias.
 */
async function parseYamlObject(body: string): Promise<Readonly<Record<string, unknown>> | null> {
  const parser = new SwaggerParser();
  try {
    await parser.parse(YAML_DOCUMENT_URL, {
      resolve: { ...OFFLINE_PARSE.resolve, body: { order: 1, canRead: true, read: () => body } },
    });
  } catch {
    // `parse` also rejects an unknown version and a document with no `paths`, but `api` then has
    // the document.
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
  readonly result: unknown;
  readonly validationProblem: string | null;
  readonly unvalidatedVersion: string | null;
}

/** The library accepts an OpenAPI 3.1 document with no `paths` only when it has `webhooks`. */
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
  // The result of the library is still untrusted data, so the checks validate it as a record.
  try {
    const result: unknown = await SwaggerParser.validate(JSON_DOCUMENT_URL, offlineParseOf(source));
    return { result, validationProblem: null, unvalidatedVersion: null };
  } catch (error) {
    // A `$ref` resolves the same way in each 3.x version, also in a later version that the library
    // refuses.
    const later = LATER_MINOR_VERSION.test(version);
    const resolvable = later ? { ...source, openapi: RESOLVABLE_VERSION } : source;
    let result: unknown;
    try {
      result = await SwaggerParser.dereference(JSON_DOCUMENT_URL, offlineParseOf(resolvable));
    } catch {
      // A reference that points nowhere stops the dereference, but the document is still a
      // published spec.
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
 * Parse an OpenAPI document into the quality stats that the checks report. A document that fails
 * validation is still a published spec: the summary covers it and carries the first problem.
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
    url: response.url,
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
 * Does the operation declare a body schema for a 4xx or 5xx response? A `$ref` that points outside
 * the document gets no credit.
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

export function scopesFromDiscovery(response: HttpResponse | undefined): string[] {
  const parsed = parseJsonBody(response);
  return isRecord(parsed) ? stringsOf(parsed['scopes_supported']) : [];
}

/** Normalised page text, to tell one page from another. */
export function normalisedText(response: HttpResponse): string {
  return pageDocument(response).mainText.slice(0, PAGE_TEXT_SAMPLE_CHARS);
}

const parsedPages = new WeakMap<HttpResponse, HtmlDocument>();

/** The parsed body of a response, parsed on the first call only. */
export function pageDocument(response: HttpResponse): HtmlDocument {
  let document = parsedPages.get(response);
  if (document === undefined) {
    document = HtmlDocument.parse(response.body);
    parsedPages.set(response, document);
  }
  return document;
}

export function okDocument(response: HttpResponse): HtmlDocument {
  return response.ok ? pageDocument(response) : HtmlDocument.parse('');
}

/** Is this 200 the catch-all page of the site: the response to a path that does not exist? */
export function isCatchAllPage(context: ScanContext, response: HttpResponse): boolean {
  if (!response.ok) return false;
  const body = normalisedText(response);
  for (const missing of [context.notFound, context.typedNotFound]) {
    if (missing.ok && body === normalisedText(missing)) return true;
  }
  return body === normalisedText(context.originHome);
}

/** The least `mainText` that a trust page needs. A shared menu makes all pages look alike. */
export const TRUST_PAGE_MIN_CHARS = 200;

/** What a storefront platform declares inline about its MCP and WebMCP support. */
export interface StorefrontMcp {
  readonly platform: 'Shopify';
  readonly endpoint: string | null;
  readonly tools: readonly string[];
}

const SHOPIFY_MCP_ENABLED = /window\.Shopify\.MCP\.enabled\s*=\s*true\b/;
const SHOPIFY_MCP_ENDPOINT = /window\.Shopify\.MCP\.mcpEndpoint\s*=\s*"((?:[^"\\]|\\.)*)"/;
const SHOPIFY_MCP_TOOLS = /window\.Shopify\.MCP\.tools\s*=\s*(\[)/;

/**
 * Shopify writes an inline `window.Shopify.MCP = { enabled, mcpEndpoint, tools }` block in each
 * storefront. The read is strict: a theme that only mentions `Shopify.MCP` declares nothing.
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

/** The index of the `]` that closes the array at `start`. Skips JSON strings. */
function matchingBracket(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  for (
    let index = start;
    index < text.length && index < start + MAX_TOOLS_ARRAY_CHARS;
    index += 1
  ) {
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

const API_PROSE = /\b(?:api reference|api docs|developer docs|rest api|graphql)\b/i;
const API_LINK_PATH = /(?:\/docs\/api|\/api\/docs)/i;

/**
 * An llms.txt line that points at an API: a link or a named artefact, not the word. A heading does
 * not count: the documentation of a library has an "API Reference" heading and no web API.
 */
const LLMS_API_TERM = /\b(?:openapi|graphql|rest api|api endpoint)\b/i;
const API_WORD = /\bapi\b/i;

/** Does a link target on this line point at an API? Sliced: a bounded pattern backtracks. */
function linkTargetMentionsApi(line: string): boolean {
  let at = 0;
  for (;;) {
    at = line.indexOf('](', at);
    if (at === -1) return false;
    const close = line.indexOf(')', at + 2);
    // A slice without a limit for each `](` is quadratic.
    const limit = at + 2 + MAX_LINK_TARGET;
    const end = Math.min(close === -1 ? line.length : close, limit);
    if (API_WORD.test(line.slice(at + 2, end))) return true;
    at = Math.max(at + 2, close === -1 ? end : close + 1);
  }
}

const MAX_LINK_TARGET = 2048;

/** Line by line: `(?:^|\n)\s*#{1,6}` is quadratic on blank lines, because `\s` matches `\n`. */
function mentionsApiSurface(body: string): boolean {
  if (LLMS_API_TERM.test(body)) return true;
  for (const line of body.split('\n')) {
    if (linkTargetMentionsApi(line)) return true;
  }
  return false;
}

/** Does this site have an API? The answer decides which protocol checks apply. */
export function hasApiSurface(context: ScanContext): boolean {
  if (context.openapi !== null) return true;
  const { resources } = context;
  if (openApiCandidates(context).some(looksLikeOpenApi)) return true;
  if (openApiCandidates(context).some(isCutOpenApiDocument)) return true;
  // `{}` at a well-known path is a catch-all that answers JSON, not an API.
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
  // `looksLikeText`, because the HTML shell of a single-page app can link to an API host.
  const { llms } = resources;
  if (llms.ok && looksLikeText(llms) && mentionsApiSurface(llms.body)) return true;
  return isSwaggerUi(context.document) || linksShowApi(context);
}

const SWAGGER_UI_SCRIPT = /swagger-ui-bundle/i;

/** A page that loads Swagger UI shows the operations of an API. */
function isSwaggerUi(document: HtmlDocument): boolean {
  return document
    .elements('script')
    .some((script) => SWAGGER_UI_SCRIPT.test(script.attr('src') ?? ''));
}

function linksShowApi(context: ScanContext): boolean {
  const hrefs = context.document.links();
  if (hrefs.length === 0) return false;
  // Relative links resolve against the page itself, which can be the target of a redirect.
  const links = hrefs.flatMap((link) => {
    try {
      return [new URL(link.href, context.page.url)];
    } catch {
      return [];
    }
  });
  // A `developer.` or `api.` host counts only below the host of the final homepage URL. Without a
  // public-suffix list, a parent such as `co.uk` is not safe.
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
  // A documentation site says "API reference" about APIs that it does not serve, so the text counts
  // only next to a link to an API document.
  return (
    API_PROSE.test(context.text) &&
    links.some((url) => API_DOCUMENT_PATH.test(url.pathname) || isSiteSubdomain(url, /^api\./i))
  );
}

const withoutTrailingDot = (host: string): string => host.replace(/\.$/, '');

const siteDomain = (host: string): string => withoutTrailingDot(host).replace(/^www\./, '');

// A `graphql` or `swagger` segment deeper in a path is often a tag or a category page.
const API_DOCUMENT_PATH =
  /\/(?:openapi|swagger)\.(?:json|ya?ml)$|\/(?:api-reference|api-docs|redoc)(?:\/|$)|^(?:\/api)?\/(?:openapi|swagger|graphql|graphiql)\/?$/i;

const PURCHASE_PATHS: ReadonlySet<string> = new Set(['/cart', '/checkout']);
const ADD_TO_CART = /add to (?:cart|bag)/i;
const PURCHASE_INTENT = /\b(?:add to cart|buy now|shop now)\b/i;

/** Does this site sell something? A purchase path must be at the root of the site. */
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

  // Product and Offer markup alone is common on SaaS sites, so it also needs a purchase path.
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

export function describeUcp(response: HttpResponse): string {
  const profile = parseJsonObject(response.body);
  if (profile === null) {
    return `${response.requestedUrl} answered with a UCP profile that is not valid JSON`;
  }
  const version =
    asString(asRecord(profile['ucp'])?.['version']) ?? asString(profile['version']) ?? '?';
  const capabilities: string[] = [];
  for (const service of recordValues(profile['services'])) {
    capabilities.push(...recordKeys(asRecord(service)?.['capabilities']));
  }
  const listed =
    capabilities.length === 0 ? '' : `, capabilities: ${capabilities.slice(0, 4).join(', ')}`;
  return `${response.requestedUrl} answered with a UCP profile (version ${version}${listed})`;
}

/** The elements with an attribute, except those inside a code-sample container. */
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
