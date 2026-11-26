/**
 * The resource budget of a scan: its deadline, bytes, requests and the abort signal of the caller.
 */

import { AbortedError, BudgetExceededError, DeadlineExceededError } from '../errors.js';

/** The reason that the scan gives when the caller cancelled it. */
export const SCAN_CANCELLED = 'the scan was cancelled';

export interface ScanBudgetOptions {
  readonly deadlineMs: number;
  /** The total decoded response bytes that the scan may read. */
  readonly maxTotalBytes: number;
  /** The maximum number of outbound requests, retries included. */
  readonly maxRequests: number;
  readonly signal?: AbortSignal;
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

/** The abort signal of one request. Disposal clears its timer and its listener. */
export interface RequestSignal extends Disposable {
  readonly signal: AbortSignal;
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
  /** The bytes promised to reads in flight, so concurrent reads cannot spend the same bytes. */
  private bytesReserved = 0;
  private requestsRefused = 0;
  private requestsStopped = false;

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
    return Math.max(0, this.maxTotalBytes - this.bytesRead - this.bytesReserved);
  }

  get requestsRemaining(): number {
    if (this.requestsStopped) return 0;
    return Math.max(0, this.maxRequests - this.requestsMade);
  }

  /**
   * Send no more requests. The budget turns each later request away, as it
   * does for a request over `maxRequests`, so a check that needs one is
   * unmeasured.
   */
  stopRequests(): void {
    this.requestsStopped = true;
  }

  get exhausted(): boolean {
    return this.remainingMs === 0 || this.requestsRemaining === 0 || this.bytesRemaining === 0;
  }

  get aborted(): boolean {
    return this.signal?.aborted === true;
  }

  /**
   * The requests that this budget refused. A refusal does not throw, so a check reads the count.
   */
  get refusals(): number {
    return this.requestsRefused;
  }

  noteRefusal(): void {
    this.requestsRefused += 1;
  }

  /** The reason that the budget stopped, for the evidence of unmeasured checks. */
  get exhaustionReason(): string | null {
    if (this.aborted) return SCAN_CANCELLED;
    if (this.remainingMs === 0) return `the ${this.deadlineMs}ms scan deadline was reached`;
    if (this.requestsStopped) return 'the scan read the homepage only';
    if (this.requestsRemaining === 0) return `the ${this.maxRequests}-request budget was spent`;
    if (this.bytesRemaining === 0) {
      return `the ${this.maxTotalBytes}-byte response budget was spent`;
    }
    return null;
  }

  /** Claim one request slot. Returns false when the budget is spent: the report is then partial. */
  tryConsumeRequest(): boolean {
    if (this.exhausted) return false;
    this.requestsMade += 1;
    return true;
  }

  /**
   * Claim an allowance for one response before the read. The grant can be smaller, or zero. Pass it
   * to `settleBytes` when the read ends, also when the read fails.
   */
  reserveBytes(requestedMax: number): number {
    const granted = Math.max(0, Math.min(requestedMax, this.bytesRemaining));
    this.bytesReserved += granted;
    return granted;
  }

  /** Grow a live reservation, up to `wanted` bytes in total. Returns the new total. */
  extendReservation(current: number, wanted: number): number {
    const extra = Math.max(0, Math.min(wanted - current, this.bytesRemaining));
    this.bytesReserved += extra;
    return current + extra;
  }

  settleBytes(reserved: number, actuallyRead: number): void {
    this.bytesReserved = Math.max(0, this.bytesReserved - reserved);
    this.bytesRead += actuallyRead;
    if (this.bytesRead > this.maxTotalBytes) {
      throw new BudgetExceededError(
        `scan read ${this.bytesRead} bytes, over its ${this.maxTotalBytes}-byte budget`,
        { details: { bytesRead: this.bytesRead, maxTotalBytes: this.maxTotalBytes } },
      );
    }
  }

  /** Limit awaited work by the deadline and the signal of the caller: DNS resolution, or a hook. */
  async race<T>(work: Promise<T>, label: string, limitMs = this.remainingMs): Promise<T> {
    const budgetedMs = this.timeoutFor(limitMs);
    using request = this.signalForRequest(budgetedMs);
    return await Promise.race([work, this.rejectWhenAborted(request.signal, label, budgetedMs)]);
  }

  private async rejectWhenAborted(
    signal: AbortSignal,
    label: string,
    budgetedMs: number,
  ): Promise<never> {
    return new Promise<never>((_resolve, reject) => {
      const fail = (): void => {
        const reason: unknown = signal.reason;
        if (reason instanceof AbortedError) reject(reason);
        else reject(new DeadlineExceededError(`${label} exceeded ${budgetedMs}ms`));
      };
      if (signal.aborted) fail();
      else signal.addEventListener('abort', fail, { once: true });
    });
  }

  /** The request timeout, or the time left in the scan when that is shorter. */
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
   * An abort signal for one request: the signal of the caller, the scan deadline, or `timeoutMs`.
   * Bind it with `using`. `AbortSignal.any` and `AbortSignal.timeout` give other abort reasons than
   * `DeadlineExceededError` and `AbortedError`, so they cannot replace this code.
   */
  signalForRequest(timeoutMs: number): RequestSignal {
    const controller = new AbortController();
    const effective = this.timeoutFor(timeoutMs);
    // Not unref'd: an unref'd timer lets Node exit before the limit when nothing else is open.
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
      [Symbol.dispose]: (): void => {
        clearTimeout(timer);
        this.signal?.removeEventListener('abort', onAbort);
      },
    };
  }
}
