/**
 * Honeyguide's error taxonomy.
 *
 * Every error this library throws is a `HoneyguideError` carrying a stable,
 * machine-readable `code`. Callers embedding the scanner (a CI step, a queue
 * worker, a web service) need to tell "you passed me nonsense" apart from "that
 * site is down" apart from "I refused to connect there on purpose", and a bare
 * `Error` with a prose message cannot express that difference.
 *
 * `code` is part of the public API and is covered by semver. Messages are not:
 * they are for humans and may be reworded.
 */

export type HoneyguideErrorCode =
  /** A caller passed an argument of the wrong type, shape, or range. */
  | 'INVALID_ARGUMENT'
  /** The runtime is missing something the library needs (e.g. no global fetch). */
  | 'UNSUPPORTED_ENVIRONMENT'
  /** An outbound request was refused by the URL policy before any connection. */
  | 'URL_REFUSED'
  /** The target could not be reached at all, so there is nothing to report on. */
  | 'TARGET_UNREACHABLE'
  /** The target answered the scanner with a block or a bot challenge, not with the site. */
  | 'TARGET_BLOCKED'
  /** A response exceeded its size cap and was truncated or dropped. */
  | 'RESPONSE_TOO_LARGE'
  /** The scan's total byte or request budget ran out. */
  | 'BUDGET_EXCEEDED'
  /** The scan's wall-clock deadline passed. */
  | 'DEADLINE_EXCEEDED'
  /** The caller aborted the scan through its AbortSignal. */
  | 'ABORTED';

export interface HoneyguideErrorOptions {
  /** Structured context for logs. Must not contain secrets. */
  readonly details?: Readonly<Record<string, unknown>>;
  readonly cause?: unknown;
}

/** Base class for everything this library throws deliberately. */
export class HoneyguideError extends Error {
  readonly code: HoneyguideErrorCode;
  readonly details: Readonly<Record<string, unknown>>;

  constructor(code: HoneyguideErrorCode, message: string, options: HoneyguideErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'HoneyguideError';
    this.code = code;
    this.details = options.details ?? {};
  }
}

/** A caller passed an argument this library cannot work with. */
export class InvalidArgumentError extends HoneyguideError {
  constructor(message: string, options: HoneyguideErrorOptions = {}) {
    super('INVALID_ARGUMENT', message, options);
    this.name = 'InvalidArgumentError';
  }
}

/** The URL policy refused a destination. No connection was attempted. */
export class UrlRefusedError extends HoneyguideError {
  /** Stable reason slug, e.g. `private-address`, `disallowed-scheme`. */
  readonly reason: string;

  constructor(reason: string, message: string, options: HoneyguideErrorOptions = {}) {
    super('URL_REFUSED', message, options);
    this.name = 'UrlRefusedError';
    this.reason = reason;
  }
}

/** The site under test could not be reached, so no report can be produced. */
export class TargetUnreachableError extends HoneyguideError {
  constructor(message: string, options: HoneyguideErrorOptions = {}) {
    super('TARGET_UNREACHABLE', message, options);
    this.name = 'TargetUnreachableError';
  }
}

/** The site blocked the scanner, so the scan has no page to score. */
export class TargetBlockedError extends HoneyguideError {
  /** `challenged` for a bot challenge, `forbidden` for HTTP 401 or 403. */
  readonly access: 'challenged' | 'forbidden';
  /** The HTTP status of the blocked response. */
  readonly status: number;
  /** The bot-protection vendor, or null when the response does not name one. */
  readonly vendor: string | null;

  constructor(
    block: { access: 'challenged' | 'forbidden'; status: number; vendor: string | null },
    message: string,
    options: HoneyguideErrorOptions = {},
  ) {
    super('TARGET_BLOCKED', message, options);
    this.name = 'TargetBlockedError';
    this.access = block.access;
    this.status = block.status;
    this.vendor = block.vendor;
  }
}

/** The scan ran out of wall-clock time. */
export class DeadlineExceededError extends HoneyguideError {
  constructor(message: string, options: HoneyguideErrorOptions = {}) {
    super('DEADLINE_EXCEEDED', message, options);
    this.name = 'DeadlineExceededError';
  }
}

/** The scan exhausted its request or byte budget. */
export class BudgetExceededError extends HoneyguideError {
  constructor(message: string, options: HoneyguideErrorOptions = {}) {
    super('BUDGET_EXCEEDED', message, options);
    this.name = 'BudgetExceededError';
  }
}

/** The caller aborted the scan. */
export class AbortedError extends HoneyguideError {
  constructor(
    message = 'the scan was aborted by its caller',
    options: HoneyguideErrorOptions = {},
  ) {
    super('ABORTED', message, options);
    this.name = 'AbortedError';
  }
}

/** The runtime cannot support an operation (missing fetch, missing DNS, ...). */
export class UnsupportedEnvironmentError extends HoneyguideError {
  constructor(message: string, options: HoneyguideErrorOptions = {}) {
    super('UNSUPPORTED_ENVIRONMENT', message, options);
    this.name = 'UnsupportedEnvironmentError';
  }
}

/** Narrowing helper for callers doing `catch (error)` under `useUnknownInCatchVariables`. */
export function isHoneyguideError(value: unknown): value is HoneyguideError {
  return value instanceof HoneyguideError;
}

/**
 * The message of an unknown thrown value, without assuming it is an Error.
 * Used wherever a caught value is folded into human-readable evidence.
 */
export function errorMessage(value: unknown): string {
  if (value instanceof Error) return withCause(value);
  if (typeof value === 'string') return value;
  return String(value);
}

/**
 * The message, followed by the causes underneath it.
 *
 * undici's fetch throws `TypeError: fetch failed` and puts the reason -- the
 * refused connection, the reset socket, the certificate error -- in `cause`.
 * Reporting only the top message turned every transport failure into the same
 * two words, in the thrown error and in check evidence alike.
 */
function withCause(error: Error): string {
  const parts = [error.message];
  let cause: unknown = error.cause;
  for (let depth = 0; depth < 3 && cause !== undefined && cause !== null; depth += 1) {
    const message = cause instanceof Error ? cause.message : typeof cause === 'string' ? cause : '';
    if (message !== '' && !parts.includes(message)) parts.push(message);
    cause = cause instanceof Error ? cause.cause : undefined;
  }
  return parts.join(': ');
}
