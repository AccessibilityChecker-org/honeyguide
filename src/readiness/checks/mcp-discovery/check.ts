import { PROTOCOL_PROBE_BYTES } from '../../limits.js';
import { probeOrigin } from '../../mcp/discovery.js';
import type { CheckDefinition, CheckResult, ScanContext } from '../../types.js';
import { isUsefulJsonDocument } from '../../analysis/json.js';
import { describeMissing } from '../../analysis/responses.js';
import { storefrontMcp } from '../../analysis/storefront-mcp.js';
import { carriesNoEvidence } from '../../../net/http-client.js';
import { REQUIRED_FIELDS } from '../../required-fields.js';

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
    // The storefront names its endpoint in markup, but the standard discovery document is absent.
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
 * The active probe, with `--probe` only. The endpoint comes from the probe origin, not from a
 * document that the target controls.
 */
async function answersJsonRpc(context: ScanContext): Promise<boolean> {
  const probes = context.originProbes;
  const origin = probeOrigin(context);
  probes.jsonRpc ??= context.http.postJson(
    `${origin}/api/mcp`,
    { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    // The site chooses the redirect, so the POST request stays on the probe origin.
    { maxBytes: PROTOCOL_PROBE_BYTES, noRetry: true, allowedOrigins: [origin] },
  );
  // The memo keeps the response, not the verdict, so each page scan records a rate-limited or
  // refused probe on its own recorder.
  const response = await probes.jsonRpc;
  if (carriesNoEvidence(response.failure)) context.access.note(response.failure?.message);
  return response.ok && response.headers.text('content-type').includes('json');
}

export const mcpDiscoveryCheck: CheckDefinition<'mcp-discovery'> = {
  id: 'mcp-discovery',
  name: 'MCP discovery',
  category: 'protocols',
  bucket: 'extended',
  weight: 2,
  audiences: ['api_tool_readiness'],
  probesOrigin: true,
  remediation:
    'The MCP server has no discovery document. Name the server in /.well-known/mcp.json, in a server card, or in your llms.txt. An agent does not use a server that it cannot find.',
  run: mcpDiscovery,
};
