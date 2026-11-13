/**
 * Assertions on the errors that the library throws.
 *
 * Only the `code` of an error is stable. A message is for a person and can
 * change, so a test that matches the message fails for the wrong reason.
 */

import assert from 'node:assert/strict';

import { HoneyguideError } from '../../src/errors.js';
import type { HoneyguideErrorCode } from '../../src/errors.js';

/**
 * A validator for `assert.throws` and `assert.rejects`: the error has this
 * code, and each given entry is in its `details` or is a field of the error
 * (the `reason` of a blocked URL).
 */
export function honeyguideError(
  code: HoneyguideErrorCode,
  details: Readonly<Record<string, unknown>> = {},
): (error: unknown) => true {
  return (error) => {
    assert.ok(error instanceof HoneyguideError, `expected a HoneyguideError, got ${String(error)}`);
    const fields = error as unknown as Readonly<Record<string, unknown>>;
    const found = Object.fromEntries(
      Object.keys(details).map((key) => [key, error.details[key] ?? fields[key]]),
    );
    assert.deepEqual({ code: error.code, ...found }, { code, ...details });
    return true;
  };
}
