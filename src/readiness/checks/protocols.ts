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
 *
 * `a2a-agent-card` and `agents-json` are in the `emerging` bucket with weight
 * 0. Almost no site has these documents, so a missing one says nothing about
 * the site. The report has the result, and the score does not count it.
 */

import { parseJsonObject } from '../../validate.js';
import { probeOrigin } from '../mcp-probe.js';
import type { CheckDefinition, CheckResult, OpenApiSummary, ScanContext } from '../types.js';
import {
  describeMissing,
  describeResponse,
  hasApiSurface,
  isCutOpenApi,
  isCutOpenApiDocument,
  isUsefulJsonDocument,
  looksLikeOpenApi,
  openApiCandidates,
  startsAsJsonObject,
  scopesFromDiscovery,
  storefrontMcp,
} from '../support.js';
import { carriesNoEvidence } from '../../net/http-client.js';
import { REQUIRED_FIELDS } from '../required-fields.js';

const OPERATION_ID_TARGET = 90;
const DESCRIPTION_TARGET = 80;
const TYPED_ERROR_TARGET = 50;
const NO_API = 'the scanner found no sign of an API on the site, so this check does not apply';
/** The error probe only needs enough body to tell JSON from HTML. */
const PROBE_CAP = 256 * 1024;

/** The result of an OpenAPI check that cannot grade a document that the byte cap cut. */
function tooLargeToCheck(context: ScanContext): CheckResult | null {
  const cut = openApiCandidates(context).find(isCutOpenApi);
  if (cut === undefined) return null;
  return {
    status: 'na',
    evidence: `not measured: ${cut.url} is larger than ${cut.byteLength} bytes, and the scanner read only that part (raise maxResponseBytes)`,
    unmeasured: true,
  };
}

/** Says that no schema check ran, so that a reader does not take silence for "valid". */
function unvalidatedNote(spec: OpenApiSummary, separator: string): string {
  if (spec.unvalidatedVersion === null) return '';
  return `${separator}the scanner has no schema for OpenAPI ${spec.unvalidatedVersion} and did not validate the document`;
}

function openapiSpec(context: ScanContext): CheckResult {
  if (context.openapi !== null) {
    const validity =
      context.openapi.validationProblem === null
        ? ''
        : '. The document is not valid against the OpenAPI schema';
    const unvalidated = unvalidatedNote(context.openapi, '; ');
    return {
      status: 'pass',
      evidence: `${context.openapi.url} is an OpenAPI document with ${context.openapi.operationCount} operations${validity}${unvalidated}`,
    };
  }
  const cut = openApiCandidates(context).find(isCutOpenApiDocument);
  if (cut !== undefined) {
    return {
      status: 'pass',
      evidence: `${cut.url} is an OpenAPI document. The scanner read only the first ${cut.byteLength} bytes (raise maxResponseBytes).`,
    };
  }
  const tooLarge = tooLargeToCheck(context);
  if (tooLarge !== null) return tooLarge;
  const found = openApiCandidates(context).find(looksLikeOpenApi);
  if (found !== undefined) {
    const syntax = startsAsJsonObject(found.body) ? 'JSON' : 'YAML';
    return {
      status: 'partial',
      evidence: `${found.url} names an OpenAPI version, and the scanner cannot parse it as ${syntax}`,
    };
  }
  if (!hasApiSurface(context)) return { status: 'na', evidence: NO_API };
  const tried = openApiCandidates(context)
    .map((response) => response.requestedUrl)
    .join(', ');
  return {
    status: 'fail',
    evidence: `the site has an API, and the scanner found no OpenAPI document in a Link header or at ${tried}`,
  };
}

function openapiQuality(context: ScanContext): CheckResult {
  const spec = context.openapi;
  if (spec === null) {
    return (
      tooLargeToCheck(context) ?? {
        status: 'na',
        evidence: 'the scanner parsed no OpenAPI document, so this check does not apply',
      }
    );
  }
  if (spec.operationCount === 0) {
    return { status: 'fail', evidence: `${spec.url} has no operations` };
  }

  const unvalidated = unvalidatedNote(spec, '; ');
  const problems: string[] = [];
  if (spec.validationProblem !== null) {
    // A generated client or an agent's tool loader will refuse it outright.
    problems.push(`the document is not valid OpenAPI: ${spec.validationProblem}`);
  }
  if (spec.operationIdPercent < OPERATION_ID_TARGET) {
    problems.push(`only ${spec.operationIdPercent}% of the operations have an operationId`);
  }
  if (spec.duplicateOperationIds.length > 0) {
    // operationId must be unique across the whole document; a duplicate makes
    // generated clients collide, so full marks for coverage would be wrong.
    const listed = spec.duplicateOperationIds.slice(0, 3).join(', ');
    problems.push(`more than one operation has the operationId ${listed}`);
  }
  if (spec.describedPercent < DESCRIPTION_TARGET) {
    problems.push(`only ${spec.describedPercent}% of the operations have a description`);
  }
  if (spec.typedErrorPercent < TYPED_ERROR_TARGET) {
    problems.push(
      `only ${spec.typedErrorPercent}% of the operations have a 4xx or 5xx response with a body schema`,
    );
  }

  if (problems.length === 0) {
    return {
      status: 'pass',
      evidence: `${spec.url} has ${spec.operationCount} operations: ${spec.operationIdPercent}% have an operationId of their own, ${spec.describedPercent}% have a description, and ${spec.typedErrorPercent}% have a 4xx or 5xx response with a body schema${unvalidated}`,
    };
  }
  return {
    status: problems.length === 1 ? 'partial' : 'fail',
    evidence: `${spec.url}: ${problems.join('; ')}${unvalidated}`,
  };
}

function oauthDiscovery(context: ScanContext): CheckResult {
  if (!hasApiSurface(context)) return { status: 'na', evidence: NO_API };
  const { oauthAuthorizationServer, openidConfiguration, oauthProtectedResource } =
    context.resources;
  const found = [
    isUsefulJsonDocument(oauthAuthorizationServer, REQUIRED_FIELDS.oauthAuthorizationServer)
      ? oauthAuthorizationServer.requestedUrl
      : null,
    isUsefulJsonDocument(openidConfiguration, REQUIRED_FIELDS.openidConfiguration)
      ? openidConfiguration.requestedUrl
      : null,
    isUsefulJsonDocument(oauthProtectedResource, REQUIRED_FIELDS.oauthProtectedResource)
      ? oauthProtectedResource.requestedUrl
      : null,
  ].filter((url): url is string => url !== null);

  if (found.length > 0) {
    return { status: 'pass', evidence: `${found.join(', ')} answered with discovery metadata` };
  }
  const tried = [oauthAuthorizationServer, openidConfiguration, oauthProtectedResource]
    .map((response) => describeMissing(response, 'discovery metadata'))
    .join('; ');
  return {
    status: 'fail',
    evidence: `the scanner found no OAuth or OpenID Connect discovery metadata: ${tried}`,
  };
}

function scopedPermissions(context: ScanContext): CheckResult {
  if (!hasApiSurface(context)) return { status: 'na', evidence: NO_API };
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
      evidence: `the OpenAPI document or the discovery metadata of ${context.finalOrigin} names ${scopes.size} OAuth scope(s): ${[...scopes].slice(0, 5).join(', ')}`,
    };
  }
  return {
    status: 'fail',
    evidence: `the scanner found no OAuth scope in the OpenAPI document or in the discovery metadata of ${context.finalOrigin}`,
  };
}

async function jsonErrorResponses(context: ScanContext): Promise<CheckResult> {
  if (!hasApiSurface(context)) return { status: 'na', evidence: NO_API };
  // One probe per origin, however many pages are scanned against it.
  const probes = context.originProbes;
  probes.apiError ??= context.http.get(
    `${context.finalOrigin}/api/honeyguide-missing-${Date.now().toString(36)}`,
    {
      headers: { accept: 'application/json' },
      maxBytes: Math.min(PROBE_CAP, context.options.maxResponseBytes),
    },
  );
  const response = await probes.apiError;
  if (carriesNoEvidence(response.failure)) context.access.note(response.failure?.message);

  if (response.status === 0) {
    const reason = response.failure?.message ?? 'network error';
    return { status: 'partial', evidence: `${describeResponse(response)}: ${reason}` };
  }
  const probe = `${response.requestedUrl}, an API path that does not exist, answered HTTP ${response.status}`;
  const isJsonBody = parseJsonObject(response.body) !== null;
  if (response.status >= 400) {
    return {
      status: isJsonBody ? 'pass' : 'fail',
      evidence: `${probe} with a body that is ${isJsonBody ? '' : 'not '}JSON`,
    };
  }
  return {
    status: 'fail',
    evidence: `${probe}, so a client cannot know that the path does not exist`,
  };
}

async function mcpDiscovery(context: ScanContext): Promise<CheckResult> {
  const { mcpJson, mcpCard, llms } = context.resources;
  if (isUsefulJsonDocument(mcpJson, REQUIRED_FIELDS.mcpJson)) {
    return {
      status: 'pass',
      evidence: `${mcpJson.requestedUrl} answered with an MCP discovery document`,
    };
  }
  if (isUsefulJsonDocument(mcpCard, REQUIRED_FIELDS.mcpCard)) {
    return { status: 'pass', evidence: `${mcpCard.requestedUrl} answered with an MCP server card` };
  }
  const missing = `${describeMissing(mcpJson, 'an MCP discovery document')}, and ${describeMissing(mcpCard, 'an MCP server card')}`;
  if (llms.ok && /mcp/i.test(llms.body)) {
    return {
      status: 'partial',
      evidence: `${llms.requestedUrl} names MCP, and the site has no discovery document: ${missing}`,
    };
  }
  const platform = storefrontMcp(context);
  if (platform !== null && platform.endpoint !== null) {
    // The storefront names its endpoint in markup an agent can read; what is
    // missing is the standard discovery document, so this is partial, like an
    // llms.txt reference, not a pass.
    return {
      status: 'partial',
      evidence: `a script on ${context.page.url} declares the MCP endpoint ${platform.endpoint} of ${platform.platform}, and the site has no discovery document: ${missing}`,
      problem: 'A page script declares the MCP endpoint, and no discovery path does',
    };
  }
  if (context.options.probe && (await answersJsonRpc(context))) {
    return {
      status: 'partial',
      evidence: `${probeOrigin(context)}/api/mcp answered a JSON-RPC request, and the site has no discovery document: ${missing}`,
    };
  }
  return { status: 'fail', evidence: missing };
}

/**
 * Active probe, `--probe` only. Same-origin by construction: the endpoint is
 * built from the probe origin rather than taken from a document the target
 * controls.
 */
async function answersJsonRpc(context: ScanContext): Promise<boolean> {
  const probes = context.originProbes;
  probes.jsonRpc ??= context.http.postJson(
    `${probeOrigin(context)}/api/mcp`,
    { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    { maxBytes: 256 * 1024, noRetry: true },
  );
  // The memo keeps the response, not the verdict, so each page scan records a
  // rate-limited or refused probe on its own recorder.
  const response = await probes.jsonRpc;
  if (carriesNoEvidence(response.failure)) context.access.note(response.failure?.message);
  return response.ok && response.headers.text('content-type').includes('json');
}

function a2aAgentCard(context: ScanContext): CheckResult {
  const { a2aCard } = context.resources;
  if (isUsefulJsonDocument(a2aCard, REQUIRED_FIELDS.a2aCard)) {
    return { status: 'pass', evidence: `${a2aCard.requestedUrl} answered with an agent card` };
  }
  if (a2aCard.ok) {
    return {
      status: 'fail',
      evidence: `${describeResponse(a2aCard)} with a body that names no agent and no endpoint`,
    };
  }
  return { status: 'fail', evidence: describeResponse(a2aCard) };
}

function agentsJson(context: ScanContext): CheckResult {
  const { agentsJson: response } = context.resources;
  if (isUsefulJsonDocument(response, REQUIRED_FIELDS.agentsJson)) {
    return {
      status: 'pass',
      evidence: `${response.requestedUrl} answered with an agents.json document`,
    };
  }
  if (response.ok) {
    return {
      status: 'fail',
      evidence: `${describeResponse(response)} with a body that declares no flow and no action`,
    };
  }
  return { status: 'fail', evidence: describeResponse(response) };
}

export const protocolChecks: readonly CheckDefinition[] = [
  {
    id: 'openapi-spec',
    name: 'OpenAPI specification',
    category: 'protocols',
    bucket: 'extended',
    weight: 3,
    remediation:
      'You have an API, and a machine cannot find a description of it. Publish an OpenAPI document at /openapi.json or /.well-known/openapi.json, so that a tool can find your endpoints without the documentation pages.',
    run: openapiSpec,
  },
  {
    id: 'openapi-quality',
    name: 'API spec is agent-callable',
    category: 'protocols',
    bucket: 'extended',
    weight: 2,
    remediation:
      'The OpenAPI document does not describe its operations well. Give each operation its own operationId and a description, and put the error responses (4xx and 5xx) in the document with a schema.',
    run: openapiQuality,
  },
  {
    id: 'oauth-discovery',
    name: 'OAuth / OIDC discovery',
    category: 'protocols',
    bucket: 'extended',
    weight: 2,
    remediation:
      'A client cannot find your authorization metadata. Publish authorization server metadata (RFC 8414) or an openid-configuration document. Without it, a client gets a status 401 and must guess the endpoints.',
    run: oauthDiscovery,
  },
  {
    id: 'scoped-permissions',
    name: 'Scoped permissions declared',
    category: 'protocols',
    bucket: 'extended',
    weight: 2,
    remediation:
      'A machine cannot read your OAuth scopes. List them in the security schemes of the OpenAPI document, or as scopes_supported in your discovery metadata. The text of the documentation does not count.',
    run: scopedPermissions,
  },
  {
    id: 'json-error-responses',
    name: 'API errors are JSON',
    category: 'protocols',
    bucket: 'extended',
    weight: 1,
    remediation:
      'The API routes answer an error with HTML. Answer an error with JSON that has a code and a message. The client of an API cannot read an HTML error page.',
    run: jsonErrorResponses,
  },
  {
    id: 'mcp-discovery',
    name: 'MCP discovery',
    category: 'protocols',
    bucket: 'extended',
    weight: 2,
    remediation:
      'The MCP server has no discovery document. Name the server in /.well-known/mcp.json, in a server card, or in your llms.txt. An agent does not use a server that it cannot find.',
    run: mcpDiscovery,
  },
  {
    id: 'a2a-agent-card',
    name: 'A2A agent card',
    category: 'protocols',
    bucket: 'emerging',
    weight: 0,
    remediation:
      'Publish an A2A Agent Card at /.well-known/agent-card.json that describes what your agent can do and its endpoints.',
    run: a2aAgentCard,
  },
  {
    id: 'agents-json',
    name: 'agents.json manifest',
    category: 'protocols',
    bucket: 'emerging',
    weight: 0,
    remediation:
      'Publish /.well-known/agents.json, which connects the goals of an agent to the flows of your API.',
    run: agentsJson,
  },
];
