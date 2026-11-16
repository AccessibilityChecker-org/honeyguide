import { parseJsonObject } from '../../../validate.js';
import { PROTOCOL_PROBE_BYTES } from '../../limits.js';
import type { CheckDefinition, CheckResult, ScanContext } from '../../types.js';
import { hasApiSurface } from '../../analysis/api-surface.js';
import { describeResponse } from '../../analysis/responses.js';
import { carriesNoEvidence } from '../../../net/http-client.js';
import { NO_API } from '../shared.js';

async function jsonErrorResponses(context: ScanContext): Promise<CheckResult> {
  if (!hasApiSurface(context)) return { status: 'na', evidence: NO_API };
  // One probe for each origin, for all its page scans.
  const probes = context.originProbes;
  probes.apiError ??= context.http.get(
    `${context.finalOrigin}/api/honeyguide-missing-${Date.now().toString(36)}`,
    {
      headers: { accept: 'application/json' },
      maxBytes: Math.min(PROTOCOL_PROBE_BYTES, context.options.maxResponseBytes),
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

export const jsonErrorResponsesCheck: CheckDefinition<'json-error-responses'> = {
  id: 'json-error-responses',
  name: 'API errors are JSON',
  category: 'protocols',
  bucket: 'extended',
  weight: 1,
  audiences: ['api_tool_readiness'],
  probesOrigin: true,
  remediation:
    'The API routes answer an error with HTML. Answer an error with JSON that has a code and a message. The client of an API cannot read an HTML error page.',
  run: jsonErrorResponses,
};
