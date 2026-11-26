/**
 * The public lists that describe the audit: the metadata of each check and of each emerging
 * signal, without the code that grades a page. `verifyCheck` runs one check.
 */

import { CHECK_DEFINITIONS } from './checks/registry.js';
import { EMERGING_DETECTORS } from './emerging.js';
import type { CheckMeta, EmergingMeta } from './report.js';
import type { CheckDefinition } from './scan-types.js';

/** A copy of the plain fields only, so the public value holds no function. */
function checkMeta(check: CheckDefinition): CheckMeta {
  return Object.freeze({
    id: check.id,
    name: check.name,
    category: check.category,
    bucket: check.bucket,
    weight: check.weight,
    // A copy, so a caller cannot change the scoring profiles through the public list.
    audiences: Object.freeze([...check.audiences]),
    remediation: check.remediation,
  });
}

/** The metadata of each check, in the order of the report. */
export const CHECKS: readonly CheckMeta[] = Object.freeze(CHECK_DEFINITIONS.map(checkMeta));

/** The metadata of each emerging signal, in the order of the report. */
export const EMERGING_SIGNALS: readonly EmergingMeta[] = Object.freeze(
  EMERGING_DETECTORS.map((signal) => Object.freeze({ id: signal.id })),
);
