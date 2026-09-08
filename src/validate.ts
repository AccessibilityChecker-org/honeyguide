/**
 * Runtime validation for values crossing a trust boundary.
 *
 * TypeScript checks the code we compile; it cannot check what a JavaScript
 * caller passes in at runtime, what a network response contains, or what a
 * `JSON.parse` produced. Every one of those is validated here before it is
 * used, so a wrong type surfaces as a precise `InvalidArgumentError` naming the
 * parameter instead of a `TypeError` thrown five frames deeper.
 *
 * Two kinds of helper live here:
 *   - `assert*` throws on bad input. Use at PUBLIC entry points, where the
 *     caller made a mistake and needs to be told.
 *   - `as*` / `is*` narrows and returns a fallback. Use on REMOTE data, where
 *     malformed input is expected and must degrade rather than throw.
 */

import { InvalidArgumentError } from './errors.js';

/** A JSON object after parsing: keys present, value types still unknown. */
export type JsonRecord = Record<string, unknown>;

function describe(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'an array';
  return `a ${typeof value}`;
}

function fail(path: string, expected: string, value: unknown): never {
  throw new InvalidArgumentError(`${path} must be ${expected}, received ${describe(value)}`, {
    details: { path, expected, received: describe(value) },
  });
}

// ---------------------------------------------------------------------------
// Assertions for public entry points
// ---------------------------------------------------------------------------

export function assertString(value: unknown, path: string): asserts value is string {
  if (typeof value !== 'string') fail(path, 'a string', value);
}

export function assertNonEmptyString(value: unknown, path: string): asserts value is string {
  assertString(value, path);
  if (value.trim() === '') {
    throw new InvalidArgumentError(`${path} must not be empty`, { details: { path } });
  }
}

export function assertBoolean(value: unknown, path: string): asserts value is boolean {
  if (typeof value !== 'boolean') fail(path, 'a boolean', value);
}

export interface NumberRange {
  readonly min?: number;
  readonly max?: number;
  readonly integer?: boolean;
}

export function assertNumberInRange(
  value: unknown,
  path: string,
  range: NumberRange = {},
): asserts value is number {
  if (typeof value !== 'number' || !Number.isFinite(value)) fail(path, 'a finite number', value);
  const { min, max, integer } = range;
  if (integer === true && !Number.isInteger(value)) {
    throw new InvalidArgumentError(`${path} must be a whole number, received ${value}`, {
      details: { path, received: value },
    });
  }
  if (min !== undefined && value < min) {
    throw new InvalidArgumentError(`${path} must be at least ${min}, received ${value}`, {
      details: { path, min, received: value },
    });
  }
  if (max !== undefined && value > max) {
    throw new InvalidArgumentError(`${path} must be at most ${max}, received ${value}`, {
      details: { path, max, received: value },
    });
  }
}

// eslint-disable-next-line @typescript-eslint/no-unsafe-function-type -- the assertion is deliberately about callability alone; the call site knows the signature.
export function assertFunction(value: unknown, path: string): asserts value is Function {
  if (typeof value !== 'function') fail(path, 'a function', value);
}

export function assertPlainObject(value: unknown, path: string): asserts value is JsonRecord {
  if (!isRecord(value)) fail(path, 'an object', value);
}

export function assertStringArray(value: unknown, path: string): asserts value is string[] {
  if (!Array.isArray(value)) fail(path, 'an array of strings', value);
  for (const [index, entry] of value.entries()) {
    if (typeof entry !== 'string') fail(`${path}[${index}]`, 'a string', entry);
  }
}

/** Reject option keys we do not understand, so a typo is not silently ignored. */
export function assertKnownKeys(value: JsonRecord, known: readonly string[], path: string): void {
  const unknownKeys = Object.keys(value).filter((key) => !known.includes(key));
  if (unknownKeys.length > 0) {
    throw new InvalidArgumentError(
      `${path} has unknown option(s): ${unknownKeys.join(', ')}. Known options: ${known.join(', ')}`,
      { details: { path, unknownKeys, known: [...known] } },
    );
  }
}

/**
 * Normalise an options argument. `undefined` becomes `{}`; anything that is not
 * a plain object is a caller mistake.
 */
export function optionsObject(value: unknown, path: string): JsonRecord {
  if (value === undefined) return {};
  assertPlainObject(value, path);
  return value;
}

// ---------------------------------------------------------------------------
// Narrowing for remote / untrusted data
// ---------------------------------------------------------------------------

export function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Parse JSON that came from the network. Returns `null` for anything that is
 * not a JSON object, including valid JSON that happens to be a string, number
 * or array, so callers never index into a primitive.
 */
export function parseJsonObject(text: string): JsonRecord | null {
  if (typeof text !== 'string' || text.length === 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  return isRecord(parsed) ? parsed : null;
}

/** Parse JSON that may legitimately be an object or an array. */
export function parseJsonValue(text: string): unknown {
  if (typeof text !== 'string' || text.length === 0) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** A record's property as a string, or `undefined` when absent or another type. */
export function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/** A record's property as a finite number, or `undefined`. */
export function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** A record's property as a record, or `undefined`. */
export function asRecord(value: unknown): JsonRecord | undefined {
  return isRecord(value) ? value : undefined;
}

/** A record's property as an array, or an empty array. Never throws. */
export function asArray(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : [];
}

/**
 * The values of a record, or an empty array for anything else.
 *
 * `Object.values` on a string returns its characters and on a number returns
 * `[]`; both are silent wrong answers when the input came off the network.
 */
export function recordValues(value: unknown): readonly unknown[] {
  return isRecord(value) ? Object.values(value) : [];
}

/** The keys of a record, or an empty array for anything else. */
export function recordKeys(value: unknown): readonly string[] {
  return isRecord(value) ? Object.keys(value) : [];
}

/** Every string in an array, dropping non-strings rather than throwing. */
export function stringsOf(value: unknown): string[] {
  return asArray(value).filter((entry): entry is string => typeof entry === 'string');
}
