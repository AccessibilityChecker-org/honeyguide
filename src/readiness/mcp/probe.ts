/**
 * The MCP quality suite: active checks against a live MCP server. It sends POST requests, so it
 * runs only with `probe: true` or `--probe`.
 *
 * Endpoint trust: discovery reads documents that the target controls, which can name an internal
 * service or a third party. Origin-derived endpoints (`/api/mcp`, `/mcp` and `mcp.<domain>` on the
 * probe origin) are probed by default. Target-supplied endpoints are probed only on the same
 * origin, unless the operator names the other hosts. Each request also passes the URL policy.
 */

import type { McpReport } from '../report.js';
import type { ScanContext } from '../scan-types.js';
import { allowedEndpoints, discoverMcpEndpoints, probeOrigin } from './discovery.js';
import { gradeSession } from './grading.js';
import { openSession } from './session.js';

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
