/**
 * Agent protocol and API checks: the machine-to-machine surfaces a site
 * publishes so agents can integrate rather than scrape. Most apply only when an
 * API surface is detected, and report `na` otherwise so they never penalise a
 * site that has no API.
 */

import { parseJsonObject } from '../../validate.js';
import type { CheckDefinition, CheckResult, ScanContext } from '../types.js';
import {
  hasApiSurface,
  isJsonResponse,
  looksLikeOpenApi,
  scopesFromDiscovery,
} from '../support.js';

const OPERATION_ID_TARGET = 90;
const DESCRIPTION_TARGET = 80;
const TYPED_ERROR_TARGET = 50;
/** The error probe only needs enough body to tell JSON from HTML. */
const PROBE_CAP = 256 * 1024;

function openapiSpec(context: ScanContext): CheckResult {
  if (context.openapi !== null) {
    return {
      status: 'pass',
      evidence: `OpenAPI spec published (${context.openapi.operationCount} operations)`,
    };
  }
  const { openapi, openapiWellKnown } = context.resources;
  if (looksLikeOpenApi(openapi) || looksLikeOpenApi(openapiWellKnown)) {
    return { status: 'partial', evidence: 'OpenAPI spec found but not parseable JSON' };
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
    return { status: 'na', evidence: 'no parseable OpenAPI spec: check not applicable' };
  }
  if (spec.operationCount === 0) {
    return { status: 'fail', evidence: 'spec has no operations' };
  }

  const problems: string[] = [];
  if (spec.operationIdPercent < OPERATION_ID_TARGET) {
    problems.push(`operationId on only ${spec.operationIdPercent}% of operations`);
  }
  if (spec.describedPercent < DESCRIPTION_TARGET) {
    problems.push(`descriptions on only ${spec.describedPercent}% of operations`);
  }
  if (spec.typedErrorPercent < TYPED_ERROR_TARGET) {
    problems.push(`documented 4xx/5xx responses on only ${spec.typedErrorPercent}% of operations`);
  }

  if (problems.length === 0) {
    return {
      status: 'pass',
      evidence: `${spec.operationCount} operations: ${spec.operationIdPercent}% operationId, ${spec.describedPercent}% described, ${spec.typedErrorPercent}% with typed errors`,
    };
  }
  return {
    status: problems.length === 1 ? 'partial' : 'fail',
    evidence: problems.join('; '),
  };
}

function oauthDiscovery(context: ScanContext): CheckResult {
  if (!hasApiSurface(context)) {
    return { status: 'na', evidence: 'no API surface detected: check not applicable' };
  }
  const { oauthAuthorizationServer, openidConfiguration, oauthProtectedResource } =
    context.resources;
  const found = [
    isJsonResponse(oauthAuthorizationServer) ? 'oauth-authorization-server' : null,
    isJsonResponse(openidConfiguration) ? 'openid-configuration' : null,
    isJsonResponse(oauthProtectedResource) ? 'oauth-protected-resource' : null,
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
  const probePath = `/api/honeyguide-missing-${Date.now().toString(36)}`;
  const response = await context.http.get(`${context.origin}${probePath}`, {
    headers: { accept: 'application/json' },
    maxBytes: Math.min(PROBE_CAP, context.options.maxResponseBytes),
  });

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
  if (isJsonResponse(mcpJson)) {
    return { status: 'pass', evidence: '/.well-known/mcp.json present' };
  }
  if (isJsonResponse(mcpCard)) {
    return { status: 'pass', evidence: 'MCP server card present' };
  }
  if (llms.ok && /mcp/i.test(llms.body)) {
    return {
      status: 'partial',
      evidence: 'MCP referenced in llms.txt but no well-known discovery document',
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
  const response = await context.http.postJson(
    `${context.origin}/api/mcp`,
    { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    { maxBytes: 256 * 1024, noRetry: true },
  );
  return response.ok && response.headers.text('content-type').includes('json');
}

function a2aAgentCard(context: ScanContext): CheckResult {
  const { a2aCard } = context.resources;
  if (isJsonResponse(a2aCard)) {
    return { status: 'pass', evidence: 'agent-card.json present' };
  }
  return { status: 'fail', evidence: `HTTP ${a2aCard.status}` };
}

function agentsJson(context: ScanContext): CheckResult {
  const { agentsJson: response } = context.resources;
  if (isJsonResponse(response)) {
    return { status: 'pass', evidence: 'agents.json present' };
  }
  return { status: 'fail', evidence: `HTTP ${response.status}` };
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
