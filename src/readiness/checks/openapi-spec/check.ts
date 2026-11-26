import type { CheckDefinition, CheckResult, ScanContext } from '../../types.js';
import { hasApiSurface } from '../../analysis/api-surface.js';
import {
  isCutOpenApiDocument,
  looksLikeOpenApi,
  openApiCandidates,
  startsAsJsonObject,
} from '../../analysis/openapi.js';
import { NO_API, tooLargeToCheck, unvalidatedNote } from '../shared.js';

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

export const openapiSpecCheck: CheckDefinition<'openapi-spec'> = {
  id: 'openapi-spec',
  name: 'OpenAPI specification',
  category: 'protocols',
  bucket: 'extended',
  weight: 3,
  audiences: ['api_tool_readiness'],
  remediation:
    'You have an API, and a machine cannot find a description of it. Publish an OpenAPI document at /openapi.json or /.well-known/openapi.json, so that a tool can find your endpoints without the documentation pages.',
  run: openapiSpec,
};
