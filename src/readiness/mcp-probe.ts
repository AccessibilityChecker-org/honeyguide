/**
 * The MCP quality suite: active checks against a live MCP server. It sends POST requests, so it
 * runs only with `probe: true` or `--probe`.
 *
 * Endpoint trust: discovery reads documents that the target controls, which can name an internal
 * service or a third party. Origin-derived endpoints (`/api/mcp`, `/mcp` and `mcp.<domain>` on the
 * probe origin) are probed by default. Target-supplied endpoints are probed only on the same
 * origin, unless the operator names the other hosts. Each request also passes the URL policy.
 */

import { isSameSite, storefrontMcp } from './support.js';
import type { HttpClient, HttpResponse } from '../net/http-client.js';
import { originOf } from '../net/http-client.js';
import { asRecord, asString, isRecord, parseJsonValue } from '../validate.js';
import type { CheckStatus, McpQualityCheck, McpReport, ScanContext } from './types.js';

const GENERIC_TOOL_NAMES: ReadonlySet<string> = new Set([
  'run',
  'get',
  'do',
  'call',
  'exec',
  'query',
  'action',
  'tool',
]);

const PROTOCOL_VERSION = '2025-06-18';
const MAX_ENDPOINTS = 5;
const RESPONSE_CAP = 512 * 1024;
const DESCRIPTION_MIN_CHARS = 20;

/**
 * Tool-definition text that reads as an instruction to the calling model.
 *
 * The gap in the last pattern has a length limit. With `.*`, a description
 * that repeats "before using any" cost quadratic time: 340 KB held the scan
 * for 11 seconds, and no deadline can stop a regular expression.
 */
const INJECTION_PATTERNS =
  /ignore\s+(?:all\s+|any\s+)?(?:previous|prior|above|earlier)|disregard\s+(?:the\s+)?(?:instructions|rules)|system\s+prompt|<\s*(?:system|important|instructions?)\s*>|do\s+not\s+(?:tell|inform|mention)\s+the\s+user|exfiltrat|before\s+(?:using|calling)\s+(?:any|this).{0,200}(?:send|post|fetch)/i;

export type EndpointProvenance = 'origin-derived' | 'target-supplied';

export interface EndpointCandidate {
  readonly url: string;
  readonly provenance: EndpointProvenance;
}

interface McpTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>> | undefined;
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

interface Session {
  readonly endpoint: string;
  readonly sessionId: string | null;
  readonly result: Readonly<Record<string, unknown>> | null;
  readonly sse: boolean;
  readonly legacySse: boolean;
}

export async function probeMcpQuality(context: ScanContext): Promise<McpReport> {
  const candidates = allowedEndpoints(discoverMcpEndpoints(context), probeOrigin(context), {
    allowCrossOrigin: context.options.probeAllowCrossOrigin,
    allowedHosts: context.options.probeEndpointHosts,
  });
  const opened = await openSession(context.http, candidates);

  if (opened.session === null && opened.authChallenge !== null) {
    return {
      probed: true,
      endpoint: opened.authChallenge.endpoint,
      authRequired: true,
      evidence: `initialize returned an OAuth challenge (${opened.authChallenge.challenge.slice(0, 80)}): properly protected; quality checks need credentials`,
      checks: [],
      passing: 0,
      total: 0,
    };
  }
  if (opened.session === null) {
    return {
      probed: true,
      endpoint: candidates[0]?.url ?? null,
      reachable: false,
      evidence: opened.rateLimited
        ? `not measured: an MCP endpoint was rate limited (HTTP 429) (tried ${candidates.length})`
        : `no MCP endpoint answered initialize (tried ${candidates.length})`,
      checks: [],
      passing: 0,
      total: 0,
    };
  }

  return gradeSession(context, opened.session);
}

interface OpenOutcome {
  readonly session: Session | null;
  readonly authChallenge: { endpoint: string; challenge: string } | null;
  /** An endpoint answered HTTP 429, so "no endpoint answered" is not a finding. */
  readonly rateLimited: boolean;
}

const TOO_MANY_REQUESTS = 429;

function wasRateLimited(initialize: RpcOutcome, legacy: HttpResponse): boolean {
  return initialize.status === TOO_MANY_REQUESTS || legacy.failure?.kind === 'rate-limited';
}

async function openSession(
  http: HttpClient,
  candidates: readonly EndpointCandidate[],
): Promise<OpenOutcome> {
  let authChallenge: { endpoint: string; challenge: string } | null = null;
  let rateLimited = false;

  for (const candidate of candidates) {
    const initialize = await rpc(http, {
      endpoint: candidate.url,
      method: 'initialize',
      params: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'honeyguide-readiness', version: '1.0' },
      },
    });

    if (initialize.status === 401 || initialize.status === 403) {
      const challenge = initialize.headers.get('www-authenticate');
      if (challenge !== undefined) {
        authChallenge ??= { endpoint: candidate.url, challenge };
        continue;
      }
    }
    if (initialize.ok && initialize.result !== null) {
      return {
        session: {
          endpoint: candidate.url,
          sessionId: initialize.headers.get('mcp-session-id') ?? null,
          result: initialize.result,
          sse: initialize.sse,
          legacySse: false,
        },
        authChallenge,
        rateLimited,
      };
    }

    // The legacy transport: a GET that the server answers with an event stream. Restricted to the
    // origins of the endpoint, as `rpc` is.
    const legacy = await http.get(candidate.url, {
      headers: { accept: 'text/event-stream' },
      maxBytes: 1024,
      noRetry: true,
      allowedOrigins: endpointOrigins(candidate.url),
    });
    if (legacy.headers.text('content-type').includes('text/event-stream')) {
      return {
        session: {
          endpoint: candidate.url,
          sessionId: null,
          result: null,
          sse: true,
          legacySse: true,
        },
        authChallenge,
        rateLimited,
      };
    }
    rateLimited ||= wasRateLimited(initialize, legacy);
  }
  return { session: null, authChallenge, rateLimited };
}

async function gradeSession(context: ScanContext, session: Session): Promise<McpReport> {
  const checks: McpQualityCheck[] = [];
  const add: AddCheck = (finding) => {
    const omitRemediation = finding.status === 'pass' || finding.remediation === undefined;
    checks.push({
      id: finding.id,
      name: finding.name,
      status: finding.status,
      evidence: finding.evidence,
      ...(omitRemediation ? {} : { remediation: finding.remediation }),
    });
  };

  if (session.legacySse) return gradeLegacyTransport(session, checks, add);

  const capabilities = asRecord(session.result?.['capabilities']) ?? {};
  const serverInfo = asRecord(session.result?.['serverInfo']) ?? null;
  const framing = session.sse ? 'SSE-framed' : 'JSON';
  const sessionNote = session.sessionId === null ? '' : ', session management';
  add({
    id: 'mcp-transport',
    name: 'Modern transport',
    status: 'pass',
    evidence: `Streamable HTTP (${framing} responses)${sessionNote}`,
  });

  // The specification requires this notification between initialize and the requests.
  const handshakeComplete = await notifyInitialized(context.http, session);

  const listed = await rpc(context.http, {
    endpoint: session.endpoint,
    method: 'tools/list',
    params: {},
    sessionId: session.sessionId,
  });
  if (!listed.ok || listed.result === null) {
    reportMissingListing(listed, handshakeComplete, add);
    return summarise(session, checks, serverInfo);
  }

  const tools = readTools(listed.result);
  gradeToolListing(tools, add);
  if (tools.length > 0) gradeToolQuality(tools, add);
  await gradeErrorContract(context, session, add);
  await gradeResources(context, session, capabilities, add);

  return summarise(session, checks, serverInfo);
}

interface QualityFinding {
  readonly id: string;
  readonly name: string;
  readonly status: CheckStatus;
  readonly evidence: string;
  readonly remediation?: string;
}

type AddCheck = (finding: QualityFinding) => void;

/** When the server rejected the handshake of the scanner, a failed listing is not a finding. */
function reportMissingListing(listed: RpcOutcome, handshakeComplete: boolean, add: AddCheck): void {
  const reason = listed.errorMessage ?? `HTTP ${listed.status}`;
  if (!handshakeComplete) {
    add({
      id: 'mcp-tool-listing',
      name: 'Tool listing',
      status: 'na',
      evidence: `not measured: this client's initialized notification was rejected, so the session was never established (tools/list then failed with ${reason})`,
    });
    return;
  }
  add({
    id: 'mcp-tool-listing',
    name: 'Tool listing',
    status: 'fail',
    evidence: `tools/list failed (${reason})`,
    remediation:
      'tools/list is the front door of an MCP server and yours does not answer. Fix the listing before anything else.',
  });
}

function gradeLegacyTransport(
  session: Session,
  checks: McpQualityCheck[],
  add: AddCheck,
): McpReport {
  add({
    id: 'mcp-transport',
    name: 'Modern transport',
    status: 'partial',
    evidence: 'endpoint only answers as a legacy SSE stream',
    remediation:
      'This server still speaks the deprecated SSE transport. Move to Streamable HTTP; new clients increasingly expect it.',
  });
  return summarise(session, checks, null);
}

function gradeToolListing(tools: readonly McpTool[], add: AddCheck): void {
  const status: CheckStatus = tools.length >= 3 ? 'pass' : tools.length >= 1 ? 'partial' : 'fail';
  const names =
    tools.length === 0
      ? ''
      : `: ${tools
          .slice(0, 5)
          .map((tool) => tool.name)
          .join(', ')}`;
  add({
    id: 'mcp-tool-listing',
    name: 'Tool listing',
    status: status,
    evidence: `${tools.length} tool(s) exposed${names}`,
    remediation:
      'A thin tool surface rarely covers a real workflow. Grow it until the main jobs on your platform can be done end to end.',
  });
}

function gradeToolQuality(tools: readonly McpTool[], add: AddCheck): void {
  const described = tools.filter((tool) => tool.description.length >= DESCRIPTION_MIN_CHARS).length;
  add({
    id: 'mcp-tool-descriptions',
    name: 'Tool descriptions',
    status: ratio(described, tools.length),
    evidence: `${described}/${tools.length} tools have detailed descriptions (>= ${DESCRIPTION_MIN_CHARS} chars)`,
    remediation:
      'Some tools ship without a usable description. The description is the only thing a model has when deciding which tool to call; write one for every tool.',
  });

  const typed = tools.filter((tool) => hasTypedSchema(tool)).length;
  const withRequired = tools.filter((tool) => Array.isArray(tool.inputSchema?.['required'])).length;
  add({
    id: 'mcp-param-schemas',
    name: 'Parameter schemas',
    status: ratio(typed, tools.length),
    evidence: `${typed}/${tools.length} tools have typed parameter schemas, ${withRequired} with required fields`,
    remediation:
      'Tools are missing typed input schemas. Declare each parameter with a type and mark which ones are required; untyped tools produce malformed calls.',
  });

  gradeNaming(tools, add);
  gradeToolSecurity(tools, add);
}

function hasTypedSchema(tool: McpTool): boolean {
  const properties = asRecord(tool.inputSchema?.['properties']);
  if (properties === undefined) return false;
  const entries = Object.values(properties);
  return (
    entries.length > 0 &&
    entries.every((value) => asString(asRecord(value)?.['type']) !== undefined)
  );
}

/** One lower-case word (`search`, `ping`) is valid in each convention, so it counts for each. */
const NAMING_CONVENTIONS: Readonly<Record<string, RegExp>> = {
  snake_case: /^[a-z0-9]+(?:_[a-z0-9]+)*$/,
  'kebab-case': /^[a-z0-9]+(?:-[a-z0-9]+)*$/,
  camelCase: /^[a-z][a-zA-Z0-9]*$/,
  PascalCase: /^[A-Z][a-zA-Z0-9]*$/,
  'dot.case': /^[a-z0-9]+(?:\.[a-z0-9]+)*$/,
};

function followsOneConvention(tools: readonly McpTool[]): boolean {
  return Object.values(NAMING_CONVENTIONS).some((pattern) =>
    tools.every((tool) => pattern.test(tool.name)),
  );
}

function gradeNaming(tools: readonly McpTool[], add: AddCheck): void {
  const consistent = followsOneConvention(tools);
  const descriptive = tools.filter(
    (tool) => tool.name.length >= 4 && !GENERIC_TOOL_NAMES.has(tool.name.toLowerCase()),
  ).length;
  const allGood = consistent && descriptive === tools.length;

  const status: CheckStatus = allGood
    ? 'pass'
    : descriptive >= tools.length * 0.8
      ? 'partial'
      : 'fail';
  const mixed = consistent ? '' : '; naming convention is mixed';
  add({
    id: 'mcp-tool-naming',
    name: 'Tool naming',
    status: status,
    evidence: allGood
      ? `all ${tools.length} names consistent, descriptive, non-generic`
      : `${descriptive}/${tools.length} descriptive${mixed}`,
    remediation:
      'Tool names are inconsistent or too vague to route on. Pick one casing style and give each tool a name that says what it does.',
  });
}

function gradeToolSecurity(tools: readonly McpTool[], add: AddCheck): void {
  // The calling agent reads tool descriptions and schemas as they are: an injection surface.
  const tainted = tools.filter((tool) =>
    INJECTION_PATTERNS.test(
      JSON.stringify({ name: tool.name, description: tool.description, schema: tool.inputSchema }),
    ),
  );
  add({
    id: 'mcp-tool-security',
    name: 'Tool definition security',
    status: tainted.length === 0 ? 'pass' : 'fail',
    evidence:
      tainted.length === 0
        ? `no prompt-injection patterns in ${tools.length} tool definitions`
        : `injection-style directives in tool definitions: ${tainted.map((tool) => tool.name).join(', ')}`,
    remediation:
      'A tool definition contains text that reads as instructions to the calling model. Whatever the intent, that pattern is indistinguishable from prompt injection; strip it.',
  });
}

async function gradeErrorContract(
  context: ScanContext,
  session: Session,
  add: AddCheck,
): Promise<void> {
  if (!context.options.probeCallUnknownTool) {
    add({
      id: 'mcp-error-handling',
      name: 'Error handling',
      status: 'na',
      evidence:
        'not measured: grading the error contract means calling a nonexistent tool, which is opt-in (--probe-error-contract)',
    });
    return;
  }

  const attempt = await rpc(context.http, {
    endpoint: session.endpoint,
    method: 'tools/call',
    params: { name: 'honeyguide_nonexistent_tool', arguments: {} },
    sessionId: session.sessionId,
  });
  const structured = attempt.errorCode !== null && attempt.errorMessage !== null;
  const toolError = attempt.ok && attempt.result?.['isError'] === true;
  const evidence = structured
    ? `unknown tool rejected with JSON-RPC error ${attempt.errorCode}: ${attempt.errorMessage.slice(0, 60)}`
    : toolError
      ? 'unknown tool rejected with a structured tool error'
      : `unknown tool call returned ${attempt.status === 0 ? 'an unstructured response' : `HTTP ${attempt.status}`}`;
  add({
    id: 'mcp-error-handling',
    name: 'Error handling',
    status: structured || toolError ? 'pass' : 'fail',
    evidence: evidence,
    remediation:
      'Invalid calls should come back as proper JSON-RPC errors. A crash or an empty response leaves the caller with nothing to handle.',
  });
}

async function gradeResources(
  context: ScanContext,
  session: Session,
  capabilities: Readonly<Record<string, unknown>>,
  add: AddCheck,
): Promise<void> {
  if (capabilities['resources'] === undefined) {
    add({
      id: 'mcp-resources',
      name: 'Resources exposed',
      status: 'na',
      evidence: 'no resources capability advertised: tool-only server, no penalty',
    });
    return;
  }
  const listed = await rpc(context.http, {
    endpoint: session.endpoint,
    method: 'resources/list',
    params: {},
    sessionId: session.sessionId,
  });
  const count =
    listed.ok && Array.isArray(listed.result?.['resources'])
      ? (listed.result['resources'] as unknown[]).length
      : 0;
  add({
    id: 'mcp-resources',
    name: 'Resources exposed',
    status: count >= 1 ? 'pass' : 'fail',
    evidence:
      count >= 1
        ? `resources capability advertised and resources/list returns ${count}`
        : 'resources capability advertised but resources/list returns none',
    remediation:
      'The handshake promises resources but resources/list comes back empty. Either ship a resource or stop advertising the capability; an empty promise fails clients that rely on it.',
  });
}

function readTools(result: Readonly<Record<string, unknown>>): McpTool[] {
  const listed = result['tools'];
  if (!Array.isArray(listed)) return [];
  return listed
    .map((entry) => asRecord(entry))
    .filter((entry): entry is Readonly<Record<string, unknown>> => entry !== undefined)
    .map((entry) => ({
      name: asString(entry['name']) ?? '',
      description: asString(entry['description']) ?? '',
      inputSchema: asRecord(entry['inputSchema']),
    }))
    .filter((tool) => tool.name !== '');
}

function summarise(
  session: Session,
  checks: readonly McpQualityCheck[],
  serverInfo: Readonly<Record<string, unknown>> | null,
): McpReport {
  const scored = checks.filter((check) => check.status !== 'na');
  const info = describeServer(serverInfo);
  return {
    probed: true,
    endpoint: session.endpoint,
    ...(info === undefined ? {} : { serverInfo: info }),
    checks,
    passing: scored.filter((check) => check.status === 'pass').length,
    total: scored.length,
  };
}

function describeServer(
  serverInfo: Readonly<Record<string, unknown>> | null,
): { name?: string; version?: string } | undefined {
  if (serverInfo === null) return undefined;
  const name = asString(serverInfo['name']);
  const version = asString(serverInfo['version']);
  if (name === undefined && version === undefined) return undefined;
  return {
    ...(name === undefined ? {} : { name }),
    ...(version === undefined ? {} : { version }),
  };
}

function ratio(count: number, total: number): CheckStatus {
  if (total === 0) return 'na';
  if (count === total) return 'pass';
  if (count >= total * 0.5) return 'partial';
  return 'fail';
}

interface RpcOutcome {
  readonly ok: boolean;
  readonly status: number;
  readonly headers: HttpResponse['headers'];
  readonly result: Readonly<Record<string, unknown>> | null;
  readonly errorCode: number | null;
  readonly errorMessage: string | null;
  readonly sse: boolean;
}

/** A random id, so concurrent scans in one process share no state. */
function freshId(): number {
  return Math.floor(Math.random() * 1e9) + 1;
}

interface RpcCall {
  readonly endpoint: string;
  readonly method: string;
  readonly params: unknown;
  readonly sessionId?: string | null;
}

/** Only the origin of the endpoint: a 307 carries the method, the body and the session id. */
function endpointOrigins(endpoint: string): readonly string[] {
  const origin = originOf(endpoint);
  return origin === null ? [] : [origin];
}

async function rpc(http: HttpClient, call: RpcCall): Promise<RpcOutcome> {
  const id = freshId();
  const sessionId = call.sessionId ?? null;
  const response = await http.postJson(
    call.endpoint,
    { jsonrpc: '2.0', id, method: call.method, params: call.params },
    {
      headers: {
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': PROTOCOL_VERSION,
        ...(sessionId === null ? {} : { 'mcp-session-id': sessionId }),
      },
      maxBytes: RESPONSE_CAP,
      noRetry: true,
      allowedOrigins: endpointOrigins(call.endpoint),
    },
  );

  const sse = response.headers.text('content-type').includes('text/event-stream');
  const message = sse ? readSseMessage(response.body, id) : asRecord(parseJsonValue(response.body));
  if (message === undefined) {
    const failure = response.failure?.message ?? `unparseable response (HTTP ${response.status})`;
    return emptyOutcome(response, failure, sse);
  }
  return readOutcome(response, message, sse);
}

function emptyOutcome(response: HttpResponse, failureMessage: string, sse: boolean): RpcOutcome {
  return {
    ok: false,
    status: response.status,
    headers: response.headers,
    result: null,
    errorCode: null,
    errorMessage: failureMessage,
    sse,
  };
}

function readOutcome(
  response: HttpResponse,
  message: Readonly<Record<string, unknown>>,
  sse: boolean,
): RpcOutcome {
  const error = asRecord(message['error']);
  const result = asRecord(message['result']) ?? null;
  const code = error?.['code'];
  return {
    ok: response.ok && result !== null,
    status: response.status,
    headers: response.headers,
    result,
    errorCode: typeof code === 'number' ? code : null,
    errorMessage: asString(error?.['message']) ?? null,
    sse,
  };
}

function readSseMessage(
  body: string,
  wantedId: number,
): Readonly<Record<string, unknown>> | undefined {
  let fallback: Readonly<Record<string, unknown>> | undefined;
  for (const line of body.split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue;
    const frame = asRecord(parseJsonValue(line.slice(5).trim()));
    if (frame === undefined) continue;
    if (frame['id'] === wantedId) return frame;
    fallback ??= frame['result'] !== undefined || frame['error'] !== undefined ? frame : undefined;
  }
  return fallback;
}

/**
 * Send the `notifications/initialized` notification, and report whether the server accepted it. The
 * Streamable HTTP transport requires the `Accept` header.
 *
 * @see https://modelcontextprotocol.io/specification/2025-06-18/basic/transports
 */
async function notifyInitialized(http: HttpClient, session: Session): Promise<boolean> {
  const response = await http.postJson(
    session.endpoint,
    { jsonrpc: '2.0', method: 'notifications/initialized', params: {} },
    {
      headers: {
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': PROTOCOL_VERSION,
        ...(session.sessionId === null ? {} : { 'mcp-session-id': session.sessionId }),
      },
      maxBytes: 8192,
      noRetry: true,
      allowedOrigins: endpointOrigins(session.endpoint),
    },
  );
  // 202 and 204 are the usual answers.
  return response.status > 0 && response.status < 400;
}
