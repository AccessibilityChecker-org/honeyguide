/** The helpers that two or more checks use. */

import type { CheckResult, OpenApiSummary, ScanContext } from '../types.js';
import { isCutOpenApi, openApiCandidates } from '../analysis/openapi.js';

export function finalUrl(context: ScanContext): string {
  return context.page.url === '' ? context.origin : context.page.url;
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
