import SwaggerParser from '@apidevtools/swagger-parser';
import { errorMessage } from '../../errors.js';
import type { HttpResponse } from '../../net/http-client.js';
import {
  asRecord,
  asString,
  isRecord,
  parseJsonObject,
  recordKeys,
  recordValues,
  stringsOf,
} from '../../validate.js';
import type { OpenApiSummary, ResourceKey, ResourceMap, ScanContext } from '../types.js';
import { parseJsonBody } from './json.js';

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
