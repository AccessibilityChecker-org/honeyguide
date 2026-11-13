/**
 * Agent protocol and API checks: the machine-to-machine surfaces a site
 * publishes so agents can integrate rather than scrape.
 *
 * Two groups, deliberately graded differently. The API checks — `openapi-spec`,
 * `openapi-quality`, `oauth-discovery`, `scoped-permissions`,
 * `json-error-responses` — apply only when an API surface is detected, and
 * report `na` otherwise: a site with no API is not worse for having no OpenAPI
 * document. The agent-surface checks — `mcp-discovery`, `a2a-agent-card`,
 * `agents-json` — apply to every site and fail when the surface is absent,
 * because publishing one is the thing being measured. The two groups are not
 * interchangeable; a site with no API can still publish an MCP server.
 */

import { parseJsonObject } from '../../validate.js';
import type { CheckDefinition, CheckResult, OpenApiSummary, ScanContext } from '../types.js';
import {
  describeStatus,
  hasApiSurface,
  isCutOpenApi,
  isCutOpenApiDocument,
  isUsefulJsonDocument,
  looksLikeOpenApi,
  openApiResponses,
  startsAsJsonObject,
  scopesFromDiscovery,
  storefrontMcp,
} from '../support.js';
import { wasNeverSent } from '../../net/http-client.js';

/**
 * The fields that make each well-known document usable.
 *
 * A generic route answering `200 {}` everywhere would otherwise earn every
 * discovery finding at once, so each document must carry at least one of the
 * fields a client would actually read.
 */
const OAUTH_FIELDS = ['issuer', 'authorization_endpoint', 'token_endpoint', 'resource'];
const OIDC_FIELDS = ['issuer', 'authorization_endpoint', 'jwks_uri'];
const MCP_FIELDS = ['servers', 'remotes', 'url', 'endpoint', 'name'];
const A2A_FIELDS = ['name', 'url', 'endpoint', 'capabilities', 'skills'];
const AGENTS_JSON_FIELDS = ['flows', 'actions', 'openapi', 'sources', 'name'];

const OPERATION_ID_TARGET = 90;
const DESCRIPTION_TARGET = 80;
const TYPED_ERROR_TARGET = 50;
/** The error probe only needs enough body to tell JSON from HTML. */
const PROBE_CAP = 256 * 1024;

/** The result of an OpenAPI check that cannot grade a document that the byte cap cut. */
function tooLargeToCheck(context: ScanContext): CheckResult | null {
  const cut = openApiResponses(context.resources).find(isCutOpenApi);
  if (cut === undefined) return null;
  return {
    status: 'na',
    evidence: `not measured: the OpenAPI document is too large to check (more than ${cut.byteLength} bytes; raise maxResponseBytes)`,
    unmeasured: true,
  };
}

/** Says that no schema check ran, so that a reader does not take silence for "valid". */
function unvalidatedNote(spec: OpenApiSummary, separator: string): string {
  if (spec.unvalidatedVersion === null) return '';
  return `${separator}OpenAPI ${spec.unvalidatedVersion} is not validated`;
}

function openapiSpec(context: ScanContext): CheckResult {
  if (context.openapi !== null) {
    const validity =
      context.openapi.validationProblem === null ? '' : ', not valid against the OpenAPI schema';
    const unvalidated = unvalidatedNote(context.openapi, ', ');
    return {
      status: 'pass',
      evidence: `OpenAPI spec published (${context.openapi.operationCount} operations${validity}${unvalidated})`,
    };
  }
  const cut = openApiResponses(context.resources).find(isCutOpenApiDocument);
  if (cut !== undefined) {
    return {
      status: 'pass',
      evidence: `OpenAPI spec published (the scanner read the first ${cut.byteLength} bytes only; raise maxResponseBytes)`,
    };
  }
  const tooLarge = tooLargeToCheck(context);
  if (tooLarge !== null) return tooLarge;
  const found = openApiResponses(context.resources).find(looksLikeOpenApi);
  if (found !== undefined) {
    const syntax = startsAsJsonObject(found.body) ? 'JSON' : 'YAML';
    return { status: 'partial', evidence: `OpenAPI spec found but not parseable ${syntax}` };
  }
  if (!hasApiSurface(context)) {
    return { status: 'na', evidence: 'no API surface detected: check not applicable' };
  }
  return {
    status: 'fail',
    evidence: 'API surface detected but no OpenAPI spec at a well-known path',
  };
}

function openapiQuality(context: ScanContext): CheckResult {
  const spec = context.openapi;
  if (spec === null) {
    return (
      tooLargeToCheck(context) ?? {
        status: 'na',
        evidence: 'no parseable OpenAPI spec: check not applicable',
      }
    );
  }
  if (spec.operationCount === 0) {
    return { status: 'fail', evidence: 'spec has no operations' };
  }

  const unvalidated = unvalidatedNote(spec, '; ');
  const problems: string[] = [];
  if (spec.validationProblem !== null) {
    // A generated client or an agent's tool loader will refuse it outright.
    problems.push(`not valid OpenAPI: ${spec.validationProblem}`);
  }
  if (spec.operationIdPercent < OPERATION_ID_TARGET) {
    problems.push(`operationId on only ${spec.operationIdPercent}% of operations`);
  }
  if (spec.duplicateOperationIds.length > 0) {
    // operationId must be unique across the whole document; a duplicate makes
    // generated clients collide, so full marks for coverage would be wrong.
    const listed = spec.duplicateOperationIds.slice(0, 3).join(', ');
    problems.push(`operationId reused: ${listed}`);
  }
  if (spec.describedPercent < DESCRIPTION_TARGET) {
    problems.push(`descriptions on only ${spec.describedPercent}% of operations`);
  }
  if (spec.typedErrorPercent < TYPED_ERROR_TARGET) {
    problems.push(
      `4xx/5xx responses with a body schema on only ${spec.typedErrorPercent}% of operations`,
    );
  }

  if (problems.length === 0) {
    return {
      status: 'pass',
      evidence: `${spec.operationCount} operations: ${spec.operationIdPercent}% operationId (unique), ${spec.describedPercent}% described, ${spec.typedErrorPercent}% with schema-typed errors${unvalidated}`,
    };
  }
  return {
    status: problems.length === 1 ? 'partial' : 'fail',
    evidence: problems.join('; ') + unvalidated,
  };
}

function oauthDiscovery(context: ScanContext): CheckResult {
  if (!hasApiSurface(context)) {
    return { status: 'na', evidence: 'no API surface detected: check not applicable' };
  }
  const { oauthAuthorizationServer, openidConfiguration, oauthProtectedResource } =
    context.resources;
  const found = [
    isUsefulJsonDocument(oauthAuthorizationServer, OAUTH_FIELDS)
      ? 'oauth-authorization-server'
      : null,
    isUsefulJsonDocument(openidConfiguration, OIDC_FIELDS) ? 'openid-configuration' : null,
    isUsefulJsonDocument(oauthProtectedResource, OAUTH_FIELDS) ? 'oauth-protected-resource' : null,
  ].filter((name): name is string => name !== null);

  if (found.length > 0) {
    return { status: 'pass', evidence: `discovery metadata: ${found.join(', ')}` };
  }
  return { status: 'fail', evidence: 'no OAuth/OIDC discovery metadata at well-known paths' };
}

function scopedPermissions(context: ScanContext): CheckResult {
  if (!hasApiSurface(context)) {
    return { status: 'na', evidence: 'no API surface detected: check not applicable' };
  }
  const { oauthProtectedResource, oauthAuthorizationServer, openidConfiguration } =
    context.resources;
  const scopes = new Set<string>([
    ...(context.openapi?.scopes ?? []),
    ...scopesFromDiscovery(oauthProtectedResource),
    ...scopesFromDiscovery(oauthAuthorizationServer),
    ...scopesFromDiscovery(openidConfiguration),
  ]);

  if (scopes.size > 0) {
    return {
      status: 'pass',
      evidence: `${scopes.size} named scope(s): ${[...scopes].slice(0, 5).join(', ')}`,
    };
  }
  return {
    status: 'fail',
    evidence: 'no machine-readable OAuth scopes in OpenAPI security schemes or discovery metadata',
  };
}

async function jsonErrorResponses(context: ScanContext): Promise<CheckResult> {
  if (!hasApiSurface(context)) {
    return { status: 'na', evidence: 'no API surface detected: check not applicable' };
  }
  // One probe per origin, however many pages are scanned against it.
  const probes = context.originProbes;
  probes.apiError ??= context.http.get(
    `${context.origin}/api/honeyguide-missing-${Date.now().toString(36)}`,
    {
      headers: { accept: 'application/json' },
      maxBytes: Math.min(PROBE_CAP, context.options.maxResponseBytes),
    },
  );
  const response = await probes.apiError;
  if (wasNeverSent(response.failure)) context.access.note();

  if (response.status === 0) {
    const reason = response.failure?.message ?? 'network error';
    return { status: 'partial', evidence: `API error probe failed (${reason})` };
  }
  const isJsonBody = parseJsonObject(response.body) !== null;
  if (response.status >= 400 && isJsonBody) {
    return {
      status: 'pass',
      evidence: `unknown API path returns HTTP ${response.status} with a JSON body`,
    };
  }
  if (response.status >= 400) {
    return {
      status: 'fail',
      evidence: `unknown API path returns HTTP ${response.status} with a non-JSON body`,
    };
  }
  return {
    status: 'fail',
    evidence: `unknown API path returns HTTP ${response.status}: agents cannot tell an API miss from a hit`,
  };
}

async function mcpDiscovery(context: ScanContext): Promise<CheckResult> {
  const { mcpJson, mcpCard, llms } = context.resources;
  if (isUsefulJsonDocument(mcpJson, MCP_FIELDS)) {
    return { status: 'pass', evidence: '/.well-known/mcp.json present' };
  }
  if (isUsefulJsonDocument(mcpCard, MCP_FIELDS)) {
    return { status: 'pass', evidence: 'MCP server card present' };
  }
  if (llms.ok && /mcp/i.test(llms.body)) {
    return {
      status: 'partial',
      evidence: 'MCP referenced in llms.txt but no well-known discovery document',
    };
  }
  const platform = storefrontMcp(context);
  if (platform !== null && platform.endpoint !== null) {
    // The storefront names its endpoint in markup an agent can read; what is
    // missing is the standard discovery document, so this is partial, like an
    // llms.txt reference, not a pass.
    return {
      status: 'partial',
      evidence: `${platform.platform} storefront declares an MCP endpoint (${platform.endpoint}) but no well-known discovery document`,
      problem:
        'The MCP endpoint is only declared in page script, not at a discovery path agents look up',
    };
  }
  if (context.options.probe && (await answersJsonRpc(context))) {
    return {
      status: 'partial',
      evidence: 'live MCP endpoint at /api/mcp but no discovery document',
    };
  }
  return { status: 'fail', evidence: 'no MCP discovery document' };
}

/**
 * Active probe, `--probe` only. Same-origin by construction: the endpoint is
 * built from the scanned origin rather than taken from a document the target
 * controls.
 */
async function answersJsonRpc(context: ScanContext): Promise<boolean> {
  const probes = context.originProbes;
  probes.jsonRpc ??= postsJsonRpc(context);
  return probes.jsonRpc;
}

async function postsJsonRpc(context: ScanContext): Promise<boolean> {
  const response = await context.http.postJson(
    `${context.origin}/api/mcp`,
    { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    { maxBytes: 256 * 1024, noRetry: true },
  );
  return response.ok && response.headers.text('content-type').includes('json');
}

function a2aAgentCard(context: ScanContext): CheckResult {
  const { a2aCard } = context.resources;
  if (isUsefulJsonDocument(a2aCard, A2A_FIELDS)) {
    return { status: 'pass', evidence: 'agent-card.json present' };
  }
  if (a2aCard.ok) {
    return { status: 'fail', evidence: 'agent-card.json present but names no agent or endpoint' };
  }
  return { status: 'fail', evidence: `no agent-card.json (${describeStatus(a2aCard)})` };
}

function agentsJson(context: ScanContext): CheckResult {
  const { agentsJson: response } = context.resources;
  if (isUsefulJsonDocument(response, AGENTS_JSON_FIELDS)) {
    return { status: 'pass', evidence: 'agents.json present' };
  }
  if (response.ok) {
    return { status: 'fail', evidence: 'agents.json present but declares no flows or actions' };
  }
  return { status: 'fail', evidence: `no agents.json (${describeStatus(response)})` };
}

export const protocolChecks: readonly CheckDefinition[] = [
  {
    id: 'openapi-spec',
    name: 'OpenAPI specification',
    category: 'protocols',
    bucket: 'extended',
    weight: 3,
    remediation:
      'You have an API but no machine-discoverable description of it. Drop an OpenAPI document at /openapi.json or /.well-known/openapi.json so tooling can find your endpoints without reading docs pages.',
    run: openapiSpec,
  },
  {
    id: 'openapi-quality',
    name: 'API spec is agent-callable',
    category: 'protocols',
    bucket: 'extended',
    weight: 2,
    remediation:
      'The spec exists but reads poorly as a tool definition. Every operation needs its own operationId and a real description, and the error responses (4xx/5xx) should be part of the schema, not folklore.',
    run: openapiQuality,
  },
  {
    id: 'oauth-discovery',
    name: 'OAuth / OIDC discovery',
    category: 'protocols',
    bucket: 'extended',
    weight: 2,
    remediation:
      'There is no discoverable auth metadata. Publish RFC 8414 authorization-server metadata or an openid-configuration document; without it a client has to hit a 401 and guess.',
    run: oauthDiscovery,
  },
  {
    id: 'scoped-permissions',
    name: 'Scoped permissions declared',
    category: 'protocols',
    bucket: 'extended',
    weight: 2,
    remediation:
      'Your OAuth scopes are not published anywhere a machine can read them. List them in the OpenAPI security schemes or as scopes_supported in your discovery metadata; documentation prose does not count.',
    run: scopedPermissions,
  },
  {
    id: 'json-error-responses',
    name: 'API errors are JSON',
    category: 'protocols',
    bucket: 'extended',
    weight: 1,
    remediation:
      'API routes answer errors with HTML. Return JSON errors with a code and message instead; an HTML error page is unreadable to whatever called the API.',
    run: jsonErrorResponses,
  },
  {
    id: 'mcp-discovery',
    name: 'MCP discovery',
    category: 'protocols',
    bucket: 'extended',
    weight: 2,
    remediation:
      'The MCP server has no discovery path. Point to it from /.well-known/mcp.json, a server card, or your llms.txt; a server nobody can find might as well be off.',
    run: mcpDiscovery,
  },
  {
    id: 'a2a-agent-card',
    name: 'A2A agent card',
    category: 'protocols',
    bucket: 'extended',
    weight: 1,
    remediation:
      'Publish an A2A Agent Card at /.well-known/agent-card.json describing your agent-facing capabilities and endpoints.',
    run: a2aAgentCard,
  },
  {
    id: 'agents-json',
    name: 'agents.json manifest',
    category: 'protocols',
    bucket: 'extended',
    weight: 1,
    remediation: 'Publish /.well-known/agents.json mapping agent intents to your API flows.',
    run: agentsJson,
  },
];
