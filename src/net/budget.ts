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

  /** What is still unspoken for: neither read nor promised to a read in flight. */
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
    if (this.requestsStopped) return 'the scan read the homepage only';
    if (this.requestsRemaining === 0) return `the ${this.maxRequests}-request budget was spent`;
    if (this.bytesRemaining === 0) {
      return `the ${this.maxTotalBytes}-byte response budget was spent`;
    }
    return null;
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
   * The reason is `DeadlineExceededError` for the time limit and `AbortedError`
   * for the caller, whatever reason the caller gave. `classifyThrow`, `race` and
   * a probe hook read it. `AbortSignal.any` and `AbortSignal.timeout` give other
   * reasons, so they cannot replace this code.
   *
   * Bind the result with `using`, so the timer and the listener end with the scope.
   */
  signalForRequest(timeoutMs: number): RequestSignal {
    const controller = new AbortController();
    const effective = this.timeoutFor(timeoutMs);
    // Not unref'd, unlike the timer of `AbortSignal.timeout`. When the awaited
    // work holds nothing open, an unref'd timer lets Node exit before the limit
    // fires. Disposal at the end of the `using` scope clears it.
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
