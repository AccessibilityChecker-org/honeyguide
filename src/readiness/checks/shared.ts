/** The helpers that two or more checks use. */

import { carriesNoEvidence } from '../../net/http-client.js';
import type { HttpResponse } from '../../net/http-client.js';
import type { CheckResult, OpenApiSummary, ScanContext } from '../types.js';
import { isCutOpenApi, openApiCandidates } from '../analysis/openapi.js';
import { PROTOCOL_PROBE_BYTES } from '../limits.js';

export function finalUrl(context: ScanContext): string {
  return context.page.url === '' ? context.origin : context.page.url;
}

/** The read limit of an active probe: sufficient bytes to tell an answer from an error page. */
export function probeBytes(context: ScanContext): number {
  return Math.min(PROTOCOL_PROBE_BYTES, context.options.maxResponseBytes);
}

/** Records a probe that the budget or the rate limit refused, so that the check is unmeasured. */
export function noteIfNoEvidence(context: ScanContext, response: HttpResponse): void {
  if (carriesNoEvidence(response.failure)) context.access.note(response.failure?.message);
}

export function byteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

export const NO_API =
  'the scanner found no sign of an API on the site, so this check does not apply';

export function tooLargeToCheck(context: ScanContext): CheckResult | null {
  const cut = openApiCandidates(context).find(isCutOpenApi);
  if (cut === undefined) return null;
  return {
    status: 'na',
    evidence: `not measured: ${cut.url} is larger than ${cut.byteLength} bytes, and the scanner read only that part (raise maxResponseBytes)`,
    unmeasured: true,
  };
}

/** Says that no schema check ran, so that a reader does not assume a valid document. */
export function unvalidatedNote(spec: OpenApiSummary, separator: string): string {
  if (spec.unvalidatedVersion === null) return '';
  return `${separator}the scanner has no schema for OpenAPI ${spec.unvalidatedVersion} and did not validate the document`;
}

export const NO_SHOP =
  'the scanner found no sign of a shop on the site, so this check does not apply';
