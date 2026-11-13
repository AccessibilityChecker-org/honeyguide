/**
 * A fake clock for tests of a timeout or a deadline.
 *
 * The test does not wait for real time, so a loaded machine cannot change the
 * result, and the assertion is on the exact time at which the code gave up.
 */

import { vi } from 'vitest';

/** Turns of the real event loop to wait for work that has no timer pending. */
const IDLE_TURNS = 50;

export interface FakeTimeResult<Value> {
  /** Milliseconds on the fake clock between the start and the settlement. */
  readonly elapsedMs: number;
  readonly value: Value;
}

/**
 * Run `work` on fake timers and advance the clock from timer to timer until
 * the promise settles. Rejects as `work` rejects. Fails when the promise is
 * still pending and no timer is left to fire.
 */
export async function runOnFakeClock<Value>(
  work: () => Promise<Value>,
): Promise<FakeTimeResult<Value>> {
  const realTurn = setImmediate;
  vi.useFakeTimers();
  try {
    const started = Date.now();
    let outcome: PromiseSettledResult<Value> | undefined;
    void work().then(
      (value) => {
        outcome = { status: 'fulfilled', value };
      },
      (reason: unknown) => {
        outcome = { status: 'rejected', reason };
      },
    );
    let idleTurns = 0;
    for (;;) {
      // A real turn of the event loop runs every microtask that is ready, so
      // the clock does not move while the work can still settle at this time.
      await new Promise((resolve) => realTurn(resolve));
      if (outcome !== undefined) break;
      if (vi.getTimerCount() > 0) {
        idleTurns = 0;
        await vi.advanceTimersToNextTimerAsync();
        continue;
      }
      idleTurns += 1;
      if (idleTurns > IDLE_TURNS) throw new Error('the work is pending and no timer is left');
    }
    if (outcome.status === 'rejected') throw outcome.reason;
    return { elapsedMs: Date.now() - started, value: outcome.value };
  } finally {
    vi.useRealTimers();
  }
}
