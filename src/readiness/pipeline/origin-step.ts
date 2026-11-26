import { errorMessage } from '../../errors.js';
import type { HttpClient } from '../../net/http-client.js';
import { CHECK_DEFINITIONS } from '../checks/registry.js';
import { buildOriginContext, buildPageContext } from '../context.js';
import type { OriginContext } from '../context.js';
import { probeOrigin } from '../mcp/discovery.js';
import { probeMcpQuality } from '../mcp/probe.js';
import type { ResolvedReadinessOptions } from '../scan-types.js';
import { gateError, rejectUnreadable } from './access.js';

export async function originPhase(
  http: HttpClient,
  origin: string,
  resolved: ResolvedReadinessOptions,
): Promise<OriginContext> {
  resolved.onProgress({ phase: 'homepage' });
  const context = await buildOriginContext(http, origin, resolved);
  if ('reached' in context) {
    if (context.gate !== undefined) throw gateError(origin, context.home, context.gate);
    rejectUnreadable(context.home, context.homeAccess, { origin });
  }
  const rateLimitedBefore = http.rateLimited;
  await runOriginProbes(http, context, resolved);
  context.rateLimited += http.rateLimited - rateLimitedBefore;
  return context;
}

async function runOriginProbes(
  http: HttpClient,
  context: OriginContext,
  resolved: ResolvedReadinessOptions,
): Promise<void> {
  const homepage = buildPageContext(
    http,
    context,
    { url: context.origin, response: context.home },
    resolved,
  );

  // This run puts the check-time responses about the origin in its memo, so a page scan sends one
  // request.
  await Promise.all(
    CHECK_DEFINITIONS.filter((check) => check.probesOrigin === true).map(async (definition) => {
      try {
        await definition.run(homepage);
      } catch {
        // The page scan runs the check again and reports the failure.
      }
    }),
  );

  if (!resolved.probe) return;
  if (probeOrigin(homepage) !== context.finalOrigin) {
    context.warnings.push(
      `the homepage redirected to another site (${new URL(context.finalOrigin).host}), so the MCP probe ` +
        `stayed on ${new URL(context.origin).host}: pass probeEndpointHosts or --probe-cross-origin to probe it`,
    );
  }
  resolved.onProgress({ phase: 'probe' });
  try {
    context.mcpReport = await probeMcpQuality(homepage);
  } catch (error) {
    context.warnings.push(`the MCP probe did not complete: ${errorMessage(error)}`);
  }
}
