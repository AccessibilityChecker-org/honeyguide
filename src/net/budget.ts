/**
 * A scan's resource budget: wall-clock deadline, total bytes, total requests,
 * and the caller's cancellation signal, in one object that every outbound
 * request consults.
 *
 * Without this, an unresponsive target sets the cost of a scan: roughly
 * `requests / concurrency × (timeout + retry)` seconds, which on a dead origin
 * ran into minutes while the CLI promised "well under 30s". Worse, nothing
 * bounded total memory, because per-response caps say nothing about forty
 * responses held at once.
 *
 * The clock is injectable so the deadline and backoff behaviour can be tested
 * without waiting for real time to pass.
 */

import { AbortedError, BudgetExceededError, DeadlineExceededError } from '../errors.js';

export interface ScanBudgetOptions {
  /** Wall-clock limit for the whole scan. */
  readonly deadlineMs: number;
  /** Total decoded response bytes the scan may hold across all requests. */
  readonly maxTotalBytes: number;
  /** Hard cap on outbound requests, retries included. */
  readonly maxRequests: number;
  /** The caller's cancellation signal, if any. */
  readonly signal?: AbortSignal;
  /** Injectable clock. Defaults to `Date.now`. */
  readonly now?: () => number;
}

export interface BudgetSnapshot {
  readonly elapsedMs: number;
  readonly remainingMs: number;
  readonly requestsMade: number;
  readonly requestsRemaining: number;
  readonly bytesRead: number;
  readonly bytesRemaining: number;
  readonly exhausted: boolean;
}

export class ScanBudget {
  private readonly deadlineMs: number;
  private readonly maxTotalBytes: number;
  private readonly maxRequests: number;
  private readonly signal: AbortSignal | null;
  private readonly now: () => number;
  private readonly startedAt: number;

  private requestsMade = 0;
  private bytesRead = 0;

  constructor(options: ScanBudgetOptions) {
    this.deadlineMs = options.deadlineMs;
    this.maxTotalBytes = options.maxTotalBytes;
    this.maxRequests = options.maxRequests;
    this.signal = options.signal ?? null;
    this.now = options.now ?? Date.now;
    this.startedAt = this.now();
  }

  get elapsedMs(): number {
    return this.now() - this.startedAt;
  }

  get remainingMs(): number {
    return Math.max(0, this.deadlineMs - this.elapsedMs);
  }

  get bytesRemaining(): number {
    return Math.max(0, this.maxTotalBytes - this.bytesRead);
  }

  get requestsRemaining(): number {
    return Math.max(0, this.maxRequests - this.requestsMade);
  }

  /** True once any limit is spent. Callers use this to stop queuing work. */
  get exhausted(): boolean {
    return this.remainingMs === 0 || this.requestsRemaining === 0 || this.bytesRemaining === 0;
  }

  get aborted(): boolean {
    return this.signal?.aborted === true;
  }

  /** Why the budget stopped, for the evidence string on unmeasured checks. */
  get exhaustionReason(): string | null {
    if (this.aborted) return 'the scan was cancelled';
    if (this.remainingMs === 0) return `the ${this.deadlineMs}ms scan deadline was reached`;
    if (this.requestsRemaining === 0) return `the ${this.maxRequests}-request budget was spent`;
    if (this.bytesRemaining === 0) {
      return `the ${this.maxTotalBytes}-byte response budget was spent`;
    }
    return null;
  }

  /** Throw if the scan may not continue. */
  assertAlive(): void {
    if (this.aborted) throw new AbortedError();
    if (this.remainingMs === 0) {
      throw new DeadlineExceededError(`scan deadline of ${this.deadlineMs}ms exceeded`, {
        details: { deadlineMs: this.deadlineMs, elapsedMs: this.elapsedMs },
      });
    }
  }

  /**
   * Claim one request slot. Returns false rather than throwing, because a
   * budget running out mid-scan should degrade the report, not destroy it.
   */
  tryConsumeRequest(): boolean {
    if (this.exhausted) return false;
    this.requestsMade += 1;
    return true;
  }

  /** Record bytes read. Throws once the aggregate cap is passed. */
  spendBytes(count: number): void {
    this.bytesRead += count;
    if (this.bytesRead > this.maxTotalBytes) {
      throw new BudgetExceededError(
        `scan read ${this.bytesRead} bytes, over its ${this.maxTotalBytes}-byte budget`,
        { details: { bytesRead: this.bytesRead, maxTotalBytes: this.maxTotalBytes } },
      );
    }
  }

  /** How many bytes a single response may still take, given the aggregate cap. */
  capFor(requestedMax: number): number {
    return Math.min(requestedMax, this.bytesRemaining);
  }

  /** The per-request timeout, shortened when less scan time than that remains. */
  timeoutFor(requestTimeoutMs: number): number {
    return Math.max(1, Math.min(requestTimeoutMs, this.remainingMs));
  }

  snapshot(): BudgetSnapshot {
    return {
      elapsedMs: this.elapsedMs,
      remainingMs: this.remainingMs,
      requestsMade: this.requestsMade,
      requestsRemaining: this.requestsRemaining,
      bytesRead: this.bytesRead,
      bytesRemaining: this.bytesRemaining,
      exhausted: this.exhausted,
    };
  }

  /**
   * An abort signal for one request: fires on the caller's signal, on the scan
   * deadline, or after `timeoutMs`, whichever comes first.
   *
   * `AbortSignal.any` would do this in one line but only exists from Node 20,
   * and Honeyguide supports 18.
   */
  signalForRequest(timeoutMs: number): { signal: AbortSignal; dispose: () => void } {
    const controller = new AbortController();
    const effective = this.timeoutFor(timeoutMs);
    // The timer is deliberately NOT unref'd. An unref'd timer does not hold the
    // event loop open, so if the request itself is not holding it either, Node
    // drains the loop and this timeout never fires: the promise waiting on it
    // hangs forever. `dispose()` clears it in a finally block, so it cannot
    // outlive the request either way.
    const timer = setTimeout(() => {
      controller.abort(new DeadlineExceededError(`request exceeded ${effective}ms`));
    }, effective);

    const onAbort = (): void => {
      controller.abort(new AbortedError());
    };
    if (this.signal !== null) {
      if (this.signal.aborted) onAbort();
      else this.signal.addEventListener('abort', onAbort, { once: true });
    }

    return {
      signal: controller.signal,
      dispose: (): void => {
        clearTimeout(timer);
        this.signal?.removeEventListener('abort', onAbort);
      },
    };
  }
}
