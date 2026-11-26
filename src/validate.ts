/**
 * Runtime validation for values that cross a trust boundary. `assert*` throws on bad input, for
 * public entry points. `as*` and `is*` narrow or return a fallback, for remote data.
 */

import { InvalidArgumentError } from './errors.js';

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

function assertString(value: unknown, path: string): asserts value is string {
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

// oxlint-disable-next-line typescript/no-unsafe-function-type -- the assertion is deliberately about callability alone; the call site knows the signature.
export function assertFunction(value: unknown, path: string): asserts value is Function {
  if (typeof value !== 'function') fail(path, 'a function', value);
}

function assertPlainObject(value: unknown, path: string): asserts value is JsonRecord {
  if (!isRecord(value)) fail(path, 'an object', value);
}

export function assertStringArray(value: unknown, path: string): asserts value is string[] {
  if (!Array.isArray(value)) fail(path, 'an array of strings', value);
  for (const [index, entry] of value.entries()) {
    if (typeof entry !== 'string') fail(`${path}[${index}]`, 'a string', entry);
  }
}

/** Reject unknown option keys, so a misspelled option is not ignored. */
export function assertKnownKeys(value: JsonRecord, known: readonly string[], path: string): void {
  const unknownKeys = Object.keys(value).filter((key) => !known.includes(key));
  if (unknownKeys.length > 0) {
    throw new InvalidArgumentError(
      `${path} has unknown option(s): ${unknownKeys.join(', ')}. Known options: ${known.join(', ')}`,
      { details: { path, unknownKeys, known: [...known] } },
    );
  }
}

/** Normalise an options argument. `undefined` becomes `{}`. A value that is not a plain object throws. */
export function optionsObject(value: unknown, path: string): JsonRecord {
  if (value === undefined) return {};
  assertPlainObject(value, path);
  return value;
}

export function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Parse JSON from the network. Returns `null` for each value that is not a JSON object. */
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

export function parseJsonValue(text: string): unknown {
  if (typeof text !== 'string' || text.length === 0) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

export function asRecord(value: unknown): JsonRecord | undefined {
  return isRecord(value) ? value : undefined;
}

function asArray(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : [];
}

/** The values of a record, or an empty array: `Object.values` of a string gives its characters. */
export function recordValues(value: unknown): readonly unknown[] {
  return isRecord(value) ? Object.values(value) : [];
}

export function recordKeys(value: unknown): readonly string[] {
  return isRecord(value) ? Object.keys(value) : [];
}

/** Each string in an array. Other values are dropped. */
export function stringsOf(value: unknown): string[] {
  return asArray(value).filter((entry): entry is string => typeof entry === 'string');
}
