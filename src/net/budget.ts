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
  /**
   * Bytes promised to in-flight reads that have not finished.
   *
   * Without this, concurrent responses each read the remaining allowance and
   * only charge it afterwards, so six parallel reads can each spend the same
   * last 64 KB. Reservations are deducted up front and reconciled on
   * completion, which makes the aggregate cap a real ceiling.
   */
  private bytesReserved = 0;
  private requestsRefused = 0;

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

  /** What is still unspoken for: neither read nor promised to a read in flight. */
  get bytesRemaining(): number {
    return Math.max(0, this.maxTotalBytes - this.bytesRead - this.bytesReserved);
  }

  /** Bytes actually read so far, excluding outstanding reservations. */
  get bytesConsumed(): number {
    return this.bytesRead;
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

  /**
   * How many requests this budget has turned away.
   *
   * A refusal returns a failed response rather than throwing, so a check that
   * asked for one and got nothing would otherwise report the site as broken.
   * Comparing this counter across a check says whether its evidence rests on a
   * request that never happened.
   */
  get refusals(): number {
    return this.requestsRefused;
  }

  /** Record that a request was turned away, by this budget or by the caller's abort. */
  noteRefusal(): void {
    this.requestsRefused += 1;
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

  /**
   * Claim an allowance for one response before reading it.
   *
   * @returns the granted allowance, which may be smaller than requested and may
   *          be zero when the budget is spent. Pass it to `settleBytes` when
   *          the read finishes, however it finishes.
   */
  reserveBytes(requestedMax: number): number {
    const granted = Math.max(0, Math.min(requestedMax, this.bytesRemaining));
    this.bytesReserved += granted;
    return granted;
  }

  /**
   * Grow a live reservation, up to `wanted` bytes in total.
   *
   * Reading a body in slices, growing the claim as it arrives, is as safe under
   * concurrency as reserving the cap up front — bytes are still claimed before
   * they are accepted — and it does not make six parallel requests each hold
   * `maxResponseBytes` they will not use.
   *
   * @returns the reservation's new total, which may be unchanged.
   */
  extendReservation(current: number, wanted: number): number {
    const extra = Math.max(0, Math.min(wanted - current, this.bytesRemaining));
    this.bytesReserved += extra;
    return current + extra;
  }

  /** Reconcile a reservation with what was actually read, releasing the rest. */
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

  /**
   * Bound any awaited work by the scan deadline and the caller's signal.
   *
   * Work that is awaited outside a request, such as DNS resolution or a
   * caller-supplied hook, is otherwise unbounded: the advertised deadline stops
   * being an end-to-end limit the moment one of those hangs.
   */
  async race<T>(work: Promise<T>, label: string, limitMs = this.remainingMs): Promise<T> {
    const budgetedMs = Math.max(1, Math.min(limitMs, this.remainingMs));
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
   *
   * Bind the result with `using`. Disposal clears the timer and removes the
   * listener from the caller's signal. A `using` binding needs `Symbol.dispose`
   * at runtime, which Node defines from 18.18. Do not lower `engines` below it.
   */
  signalForRequest(timeoutMs: number): RequestSignal {
    const controller = new AbortController();
    const effective = this.timeoutFor(timeoutMs);
    // The timer is deliberately NOT unref'd. An unref'd timer does not hold the
    // event loop open, so if the request itself is not holding it either, Node
    // drains the loop and this timeout never fires: the promise waiting on it
    // hangs forever. Disposal at the end of the `using` scope clears it, so it
    // cannot outlive the request either way.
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
