/**
 * The concurrency gate, measured.
 *
 * `maxConcurrent` is a promise to the operator of a scanned site, and the size of a byte
 * reservation depends on it, so it must be a real limit. A test that does not count the requests in
 * flight cannot fail on too many of them. So these tests measure the peak number in flight, and
 * completion, over orders of events that open the window for each fault: a count above the limit,
 * and a lost wake-up.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import { ScanBudget } from '../../src/net/budget.js';
import { HttpClient } from '../../src/net/http-client.js';
import { UrlPolicy } from '../../src/net/url-policy.js';
import { stubResolver } from '../support/net.js';

/** Counts what is actually in flight, from inside the fetch stand-in. */
interface Tracker {
  readonly fetchImpl: typeof fetch;
  peak(): number;
}

function tracking(settle: (index: number) => Promise<void>): Tracker {
  let live = 0;
  let peak = 0;
  let served = 0;

  const fetchImpl = (async () => {
    const index = served;
    served += 1;
    live += 1;
    peak = Math.max(peak, live);
    try {
      await settle(index);
      return new Response('x', { status: 200, headers: { 'content-type': 'text/html' } });
    } finally {
      live -= 1;
    }
  }) as unknown as typeof fetch;

  return { fetchImpl, peak: () => peak };
}

function clientWith(maxConcurrent: number, fetchImpl: typeof fetch): HttpClient {
  return new HttpClient({
    fetchImpl,
    policy: new UrlPolicy({ resolve: stubResolver({}) }),
    budget: new ScanBudget({
      deadlineMs: 60_000,
      maxTotalBytes: 32 * 1024 * 1024,
      maxRequests: 10_000,
    }),
    userAgent: 'honeyguide-test',
    defaultMaxBytes: 64 * 1024,
    maxConcurrent,
    maxRetries: 0,
    random: () => 0,
    sleep: async () => undefined,
  });
}

/**
 * The ways in which a response can settle. A settle on the microtask queue lets a `run()` from an
 * earlier microtask pass the limit in a faulty gate. A settle on the macrotask queue shows a lost
 * wake-up.
 */
const SETTLERS: readonly {
  readonly what: string;
  readonly settle: (index: number) => Promise<void>;
}[] = [
  { what: 'resolved microtask', settle: async () => undefined },
  {
    what: 'a chain of microtasks',
    settle: async () => {
      for (let step = 0; step < 20; step += 1) await Promise.resolve();
    },
  },
  { what: 'a macrotask', settle: async () => new Promise((resolve) => setTimeout(resolve, 0)) },
  {
    what: 'alternating micro and macro',
    settle: async (index) =>
      index % 2 === 0 ? undefined : new Promise((resolve) => setTimeout(resolve, 0)),
  },
  {
    what: 'the first request slowest',
    settle: async (index) =>
      index === 0 ? new Promise((resolve) => setTimeout(resolve, 5)) : undefined,
  },
];

describe('property: maxConcurrent is never exceeded, and never deadlocks', () => {
  for (const limit of [1, 2, 6]) {
    for (const settler of SETTLERS) {
      it(`limit ${limit}, ${settler.what}, launched together`, async () => {
        const tracker = tracking(settler.settle);
        const client = clientWith(limit, tracker.fetchImpl);
        const responses = await Promise.all(
          Array.from({ length: 40 }, (_unused, index) => client.get(`https://x.example/${index}`)),
        );
        assert.equal(responses.length, 40, 'every request must complete');
        assert.ok(
          tracker.peak() <= limit,
          `peak in flight was ${tracker.peak()} against maxConcurrent ${limit}`,
        );
      });

      it(`limit ${limit}, ${settler.what}, launched from completions`, async () => {
        // Each request launches the next from its own `.then`, so a new `run()`
        // always arrives as a microtask queued behind a completing one. That is
        // the interleaving the over-subscribing version needed.
        const tracker = tracking(settler.settle);
        const client = clientWith(limit, tracker.fetchImpl);

        let launched = 0;
        const chain = async (): Promise<void> => {
          if (launched >= 30) return;
          launched += 1;
          await client.get(`https://x.example/${launched}`);
          await chain();
        };
        await Promise.all([chain(), chain(), chain()]);

        assert.equal(launched, 30, 'every request must complete');
        assert.ok(
          tracker.peak() <= limit,
          `peak in flight was ${tracker.peak()} against maxConcurrent ${limit}`,
        );
      });
    }
  }

  it('holds when a request arrives from a microtask chain of any depth', async () => {
    // The window for a count above the limit: a `run()` whose microtask was queued before the
    // releasing task completed sees a free slot that a parked waiter already has. The depth that
    // hits it depends on the number of microtasks of the client, so the test tries each depth.
    const worst: string[] = [];

    for (let depth = 0; depth <= 24; depth += 1) {
      const tracker = tracking(async () => undefined);
      const client = clientWith(1, tracker.fetchImpl);

      const first = client.get('https://x.example/1');
      const second = client.get('https://x.example/2');

      let chain: Promise<unknown> = Promise.resolve();
      for (let step = 0; step < depth; step += 1) chain = chain.then(() => undefined);
      const third = chain.then(async () => client.get('https://x.example/3'));

      await Promise.all([first, second, third]);
      if (tracker.peak() > 1) worst.push(`depth ${depth}: peak ${tracker.peak()}`);
    }

    assert.deepEqual(worst, [], `maxConcurrent 1 was exceeded:\n  ${worst.join('\n  ')}`);
  });

  it('reaches the limit, so the bound is not passing by accident', () => {
    // A gate that ran everything serially would satisfy every assertion above.
    const tracker = tracking(async () => new Promise((resolve) => setTimeout(resolve, 5)));
    const client = clientWith(6, tracker.fetchImpl);
    return Promise.all(
      Array.from({ length: 24 }, (_unused, index) => client.get(`https://x.example/${index}`)),
    ).then(() => {
      assert.equal(tracker.peak(), 6, `peak in flight was only ${tracker.peak()} of 6`);
    });
  });
});
