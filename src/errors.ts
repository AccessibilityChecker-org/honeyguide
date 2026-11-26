/**
 * Each error of the library is a `HoneyguideError` with a stable `code`. The messages can change.
 */

export type HoneyguideErrorCode =
  | 'INVALID_ARGUMENT'
  | 'UNSUPPORTED_ENVIRONMENT'
  | 'URL_REFUSED'
  | 'TARGET_UNREACHABLE'
  /** The target answered the scanner with a block or a bot challenge, not with the site. */
  | 'TARGET_BLOCKED'
  /** A response was larger than its size cap. */
  | 'RESPONSE_TOO_LARGE'
  | 'BUDGET_EXCEEDED'
  | 'DEADLINE_EXCEEDED'
  | 'ABORTED';

/** The options of a `HoneyguideError`. */
export interface HoneyguideErrorOptions {
  /** Structured context for logs. It must not contain secrets. */
  readonly details?: Readonly<Record<string, unknown>>;
  readonly cause?: unknown;
}

/** The base class of each error that the library throws on purpose. */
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

/** The caller passed an argument that the library cannot use. */
export class InvalidArgumentError extends HoneyguideError {
  constructor(message: string, options: HoneyguideErrorOptions = {}) {
    super('INVALID_ARGUMENT', message, options);
    this.name = 'InvalidArgumentError';
  }
}

/** The URL policy refused a destination. The scanner did not connect. */
export class UrlRefusedError extends HoneyguideError {
  /** The stable reason slug, for example `private-address` or `disallowed-scheme`. */
  readonly reason: string;

  constructor(reason: string, message: string, options: HoneyguideErrorOptions = {}) {
    super('URL_REFUSED', message, options);
    this.name = 'UrlRefusedError';
    this.reason = reason;
  }
}

/** The scanner could not reach the site, so it has no report. */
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

/** The scan passed its wall-clock deadline. */
export class DeadlineExceededError extends HoneyguideError {
  constructor(message: string, options: HoneyguideErrorOptions = {}) {
    super('DEADLINE_EXCEEDED', message, options);
    this.name = 'DeadlineExceededError';
  }
}

/** The scan spent its request or byte budget. */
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

/** The runtime cannot do an operation, for example without fetch or DNS. */
export class UnsupportedEnvironmentError extends HoneyguideError {
  constructor(message: string, options: HoneyguideErrorOptions = {}) {
    super('UNSUPPORTED_ENVIRONMENT', message, options);
    this.name = 'UnsupportedEnvironmentError';
  }
}

/** A type guard for `catch (error)` with `useUnknownInCatchVariables`. */
export function isHoneyguideError(value: unknown): value is HoneyguideError {
  return value instanceof HoneyguideError;
}

/** The message of a thrown value of unknown type, for evidence text. */
export function errorMessage(value: unknown): string {
  if (value instanceof Error) return withCause(value);
  if (typeof value === 'string') return value;
  return String(value);
}

/** The message, followed by its causes: the fetch of undici puts the reason in `cause`. */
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
