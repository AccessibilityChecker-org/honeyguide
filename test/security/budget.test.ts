/**
 * The scan budget as a real limit. Each test fails when the control that it names is removed, and
 * does not pass only because the load stays below the limit.
 */

import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';

import { describe, it } from 'vitest';

import { AbortedError, BudgetExceededError, DeadlineExceededError } from '../../src/errors.js';
import { ScanBudget } from '../../src/net/budget.js';
import { HttpClient } from '../../src/net/http-client.js';
import { UrlPolicy } from '../../src/net/url-policy.js';
import { FakeClock, fetchWith, stubResolver } from '../support/net.js';
import { runOnFakeClock } from '../support/time.js';

const KILOBYTE = 1024;

/** A response whose body arrives in chunks, with a gate to hold it open. */
function chunkedResponse(chunkCount: number, chunkSize: number, hold?: Promise<void>): Response {
  const encoder = new TextEncoder();
  let sent = 0;
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (sent === 0 && hold !== undefined) await hold;
      if (sent >= chunkCount) {
        controller.close();
        return;
      }
      sent += 1;
      controller.enqueue(encoder.encode('x'.repeat(chunkSize)));
    },
  });
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/html' } });
}

function clientWith(options: {
  maxTotalBytes: number;
  maxResponseBytes: number;
  maxConcurrent: number;
  fetchImpl: typeof fetch;
}): { client: HttpClient; budget: ScanBudget } {
  const budget = new ScanBudget({
    deadlineMs: 60_000,
    maxTotalBytes: options.maxTotalBytes,
    maxRequests: 100,
  });
  const client = new HttpClient({
    fetchImpl: options.fetchImpl,
    policy: new UrlPolicy({ resolve: stubResolver({}) }),
    budget,
    userAgent: 'honeyguide-test',
    defaultMaxBytes: options.maxResponseBytes,
    maxConcurrent: options.maxConcurrent,
    maxRetries: 0,
    random: () => 0,
    sleep: async () => undefined,
  });
  return { client, budget };
}

describe('aggregate byte budget', () => {
  it('holds when six responses read concurrently, each large enough to spend it', async () => {
    // Every response would individually take the whole remaining allowance. If
    // the allowance is sampled per response rather than reserved, six parallel
    // reads spend it six times over.
    const fetchImpl = fetchWith(async () => chunkedResponse(200, KILOBYTE));
    const { client, budget } = clientWith({
      maxTotalBytes: 64 * KILOBYTE,
      maxResponseBytes: 64 * KILOBYTE,
      maxConcurrent: 6,
      fetchImpl,
    });

    const responses = await Promise.all(
      Array.from({ length: 6 }, (_unused, index) => client.get(`https://example.com/${index}`)),
    );
    const totalRead = responses.reduce((sum, response) => sum + response.byteLength, 0);

    assert.ok(
      totalRead <= 64 * KILOBYTE,
      `read ${totalRead} bytes against a ${64 * KILOBYTE}-byte budget`,
    );
    assert.equal(budget.snapshot().bytesRead, totalRead);

    // The cap assertion alone is not sufficient: if five of the six reads come back as successful
    // empty documents, the total is below the cap. Each response must be a complete read or an
    // explicit budget failure, never a silent fragment.
    for (const response of responses) {
      if (response.failure !== null) {
        assert.equal(response.failure.kind, 'budget');
        assert.equal(response.ok, false);
        continue;
      }
      assert.ok(
        response.byteLength > 0,
        'a successful response must not be an empty body the budget refused to read',
      );
    }
    assert.ok(
      responses.some((response) => response.failure?.kind === 'budget'),
      'six 64 KiB reads against a 64 KiB budget: some must be refused',
    );
  });

  it('actually reaches the limit, so the assertion can fail', async () => {
    const fetchImpl = fetchWith(async () => chunkedResponse(100, KILOBYTE));
    const { client, budget } = clientWith({
      maxTotalBytes: 8 * KILOBYTE,
      maxResponseBytes: 8 * KILOBYTE,
      maxConcurrent: 1,
      fetchImpl,
    });

    const first = await client.get('https://example.com/a');
    assert.equal(first.byteLength, 8 * KILOBYTE, 'the first read should exhaust the budget');
    assert.equal(first.truncated, true, 'and should be cut short at the cap');
    assert.equal(budget.bytesRemaining, 0);

    const second = await client.get('https://example.com/b');
    assert.equal(second.failure?.kind, 'budget', 'nothing further should be requested');
  });
});

describe('concurrency limit', () => {
  it('counts a request as in flight until its BODY is finished, not its headers', async () => {
    // Headers arriving is not the end of a request. A gate released on the
    // response object lets a third request start while two bodies are still
    // streaming, which is the overlap this limit exists to prevent.
    let releaseBodies: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      releaseBodies = resolve;
    });

    let started = 0;
    const fetchImpl = fetchWith(async () => {
      started += 1;
      // The first two responses hold their bodies open; later ones do not.
      return started <= 2 ? chunkedResponse(4, KILOBYTE, held) : chunkedResponse(1, KILOBYTE);
    });

    const { client } = clientWith({
      maxTotalBytes: 1024 * KILOBYTE,
      maxResponseBytes: 64 * KILOBYTE,
      maxConcurrent: 2,
      fetchImpl,
    });

    const inFlight = [
      client.get('https://example.com/1'),
      client.get('https://example.com/2'),
      client.get('https://example.com/3'),
    ];

    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(started, 2, `a third request started while two bodies were still open`);

    releaseBodies();
    await Promise.all(inFlight);
    assert.equal(started, 3, 'the third request should run once a slot frees');
  });
});

describe('scan deadline', () => {
  it('bounds DNS resolution, not just the request that follows it', async () => {
    // A resolver that never settles is awaited outside any request timeout, so
    // without an explicit bound the advertised deadline stops applying.
    const clock = new FakeClock();
    const budget = new ScanBudget({
      deadlineMs: 400,
      maxTotalBytes: 1024 * KILOBYTE,
      maxRequests: 10,
      now: clock.now,
    });
    const client = new HttpClient({
      fetchImpl: async () => new Response('never reached'),
      policy: new UrlPolicy({
        resolve: async () =>
          new Promise<string[]>(() => {
            // never settles: a resolver that hangs
          }),
      }),
      budget,
      userAgent: 'honeyguide-test',
      requestTimeoutMs: 120,
      maxRetries: 0,
      random: () => 0,
      sleep: async () => undefined,
    });

    const { elapsedMs, value: response } = await runOnFakeClock(async () =>
      client.get('https://example.com/'),
    );

    assert.equal(response.status, 0, 'a hung resolver must not produce a response');
    assert.equal(
      response.failure?.kind,
      'timeout',
      `a hung resolver must end as a timeout, got ${JSON.stringify(response.failure)}`,
    );
    assert.equal(elapsedMs, 120, 'the request ends at its 120ms timeout');
  });

  it('stops in-flight work when the caller aborts mid-request', async () => {
    const controller = new AbortController();
    const budget = new ScanBudget({
      deadlineMs: 30_000,
      maxTotalBytes: 1024 * KILOBYTE,
      maxRequests: 10,
      signal: controller.signal,
    });
    const client = new HttpClient({
      fetchImpl: async (_url: string, init: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => {
            const error = new Error('aborted');
            error.name = 'AbortError';
            reject(error);
          });
        }),
      policy: new UrlPolicy({ resolve: stubResolver({}) }),
      budget,
      userAgent: 'honeyguide-test',
      requestTimeoutMs: 30_000,
      maxRetries: 0,
      random: () => 0,
      sleep: async () => undefined,
    });

    // Abort only after the request is genuinely under way.
    const startedAt = Date.now();
    const pending = client.get('https://example.com/');
    setTimeout(() => {
      controller.abort();
    }, 20);

    const response = await pending;
    const elapsed = Date.now() - startedAt;
    assert.equal(response.status, 0);
    // This transport rejects with a plain AbortError that does not carry the
    // abort reason, so the client cannot tell the caller abort from a timeout.
    // Only the elapsed time shows that the abort, not the 30s timer, stopped it.
    assert.equal(
      response.failure?.kind,
      'timeout',
      `an AbortError without a reason must end as a timeout, got ${JSON.stringify(response.failure)}`,
    );
    assert.ok(elapsed < 1_000, `the caller abort took ${elapsed}ms to stop the request`);
  });

  it('cancels a response whose body stalls after the headers arrive', async () => {
    const stalled = new Promise<void>(() => {
      // deliberately never settles
    });
    const fetchImpl = fetchWith(async () => chunkedResponse(10, KILOBYTE, stalled));
    const budget = new ScanBudget({
      deadlineMs: 30_000,
      maxTotalBytes: 1024 * KILOBYTE,
      maxRequests: 10,
    });
    const client = new HttpClient({
      fetchImpl,
      policy: new UrlPolicy({ resolve: stubResolver({}) }),
      budget,
      userAgent: 'honeyguide-test',
      requestTimeoutMs: 150,
      maxRetries: 0,
      random: () => 0,
      sleep: async () => undefined,
    });

    const { elapsedMs, value: response } = await runOnFakeClock(async () =>
      client.get('https://example.com/'),
    );

    assert.equal(elapsedMs, 150, 'the read ends at the 150ms request timeout');
    assert.ok(
      response.failure !== null || response.truncated,
      'a stalled body should end as a failure or a truncated read',
    );
  });
});

/** A transport that waits for the request signal and rejects with its reason, as fetch does. */
const fetchUntilAborted = fetchWith(
  async (_url: string, init: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      const signal = init.signal;
      if (signal === null || signal === undefined) return;
      signal.addEventListener('abort', () => {
        const reason: unknown = signal.reason;
        reject(reason instanceof Error ? reason : new Error(String(reason)));
      });
    }),
);

/** A resolver that never answers, so the address check waits until the budget stops it. */
const hungResolver = async (): Promise<string[]> => new Promise<string[]>(() => undefined);

function abortableClient(
  budget: ScanBudget,
  requestTimeoutMs: number,
  resolve: (hostname: string) => Promise<readonly string[]> = stubResolver({}),
): HttpClient {
  return new HttpClient({
    fetchImpl: fetchUntilAborted,
    policy: new UrlPolicy({ resolve }),
    budget,
    userAgent: 'honeyguide-test',
    requestTimeoutMs,
    maxRetries: 0,
    random: () => 0,
    sleep: async () => undefined,
  });
}

function cancellableBudget(signal: AbortSignal): ScanBudget {
  return new ScanBudget({ deadlineMs: 30_000, maxTotalBytes: KILOBYTE, maxRequests: 10, signal });
}

describe('why a request stopped', () => {
  it('reports a per-request timeout as a timeout with its limit', async () => {
    const budget = new ScanBudget({ deadlineMs: 30_000, maxTotalBytes: KILOBYTE, maxRequests: 10 });
    const response = await abortableClient(budget, 40).get('https://example.com/');

    assert.deepEqual(response.failure, { kind: 'timeout', message: 'request exceeded 40ms' });
  });

  it('shortens the request timeout to what is left of the scan deadline', async () => {
    const clock = new FakeClock();
    const budget = new ScanBudget({
      deadlineMs: 1_000,
      maxTotalBytes: KILOBYTE,
      maxRequests: 10,
      now: clock.now,
    });
    clock.advance(960);
    const client = abortableClient(budget, 30_000);

    const response = await client.get('https://example.com/');
    assert.deepEqual(response.failure, { kind: 'timeout', message: 'request exceeded 40ms' });
  });

  it('reports a caller abort as an abort, during a request and during the address check', async () => {
    const controller = new AbortController();
    const budget = cancellableBudget(controller.signal);
    const pending = Promise.all([
      abortableClient(budget, 30_000).get('https://example.com/'),
      abortableClient(budget, 30_000, hungResolver).get('https://example.com/'),
    ]);
    setTimeout(() => {
      controller.abort('the user pressed stop');
    }, 20);

    const aborted = { kind: 'aborted', message: 'the scan was aborted by its caller' };
    const [request, addressCheck] = await pending;
    assert.deepEqual(request.failure, aborted);
    assert.deepEqual(addressCheck.failure, aborted);
  });

  it('reports a hung address check as a timeout with its limit', async () => {
    const budget = new ScanBudget({ deadlineMs: 30_000, maxTotalBytes: KILOBYTE, maxRequests: 10 });
    const response = await abortableClient(budget, 40, hungResolver).get('https://example.com/');

    assert.deepEqual(response.failure, { kind: 'timeout', message: 'address check exceeded 40ms' });
  });

  it('gives a hook signal a Honeyguide reason for a timeout and for a caller abort', async () => {
    const budget = new ScanBudget({ deadlineMs: 30_000, maxTotalBytes: KILOBYTE, maxRequests: 10 });
    const timed = budget.signalForRequest(20);
    await new Promise((resolve) => {
      timed.signal.addEventListener('abort', resolve);
    });
    assert.ok(timed.signal.reason instanceof DeadlineExceededError);
    timed[Symbol.dispose]();

    const controller = new AbortController();
    const request = cancellableBudget(controller.signal).signalForRequest(30_000);
    controller.abort('the user pressed stop');
    assert.ok(request.signal.reason instanceof AbortedError);
    request[Symbol.dispose]();
  });

  it('stops listening to the caller signal once a request is disposed', () => {
    // One caller signal can serve many scans and many requests in each. A
    // listener left on it for each one leaks, and past ten Node prints a warning.
    const controller = new AbortController();
    for (let scan = 0; scan < 3; scan += 1) {
      const budget = cancellableBudget(controller.signal);
      for (let request = 0; request < 3; request += 1) {
        budget.signalForRequest(30_000)[Symbol.dispose]();
      }
    }
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  });

  it('holds the process open only while the work is pending', async () => {
    // A caller hook can be a promise that holds no timer and no socket. Only
    // this timer then stops Node from exiting before the limit ends the wait.
    const budget = new ScanBudget({ deadlineMs: 30_000, maxTotalBytes: KILOBYTE, maxRequests: 1 });
    const before = heldTimers();
    const pending = budget.race(Promise.resolve('settled'), 'hook', 30_000);
    assert.equal(heldTimers(), before + 1);
    assert.equal(await pending, 'settled');
    assert.equal(heldTimers(), before);
  });
});

/** The timers that keep this process alive. An unref'd or a cleared timer does not count. */
function heldTimers(): number {
  return process.getActiveResourcesInfo().filter((resource) => resource === 'Timeout').length;
}

describe('budget: a scan that stops its requests', () => {
  it('turns each later request away without a call of the transport', async () => {
    let calls = 0;
    const { client, budget } = clientWith({
      maxTotalBytes: 64 * KILOBYTE,
      maxResponseBytes: 8 * KILOBYTE,
      maxConcurrent: 2,
      fetchImpl: (async () => {
        calls += 1;
        return chunkedResponse(1, 16);
      }) as unknown as typeof fetch,
    });
    const first = await client.get('https://site.example/');
    assert.equal(first.ok, true);

    budget.stopRequests();
    const second = await client.get('https://site.example/llms.txt');
    assert.equal(calls, 1);
    assert.equal(second.failure?.kind, 'budget');
    assert.equal(second.failure.message, 'not requested: the scan read the homepage only');
    assert.equal(budget.refusals, 1);
    assert.equal(budget.snapshot().requestsMade, 1);
  });
});

describe('the accounts of the scan budget', () => {
  const budgetOf = (
    options: Partial<ConstructorParameters<typeof ScanBudget>[0]> = {},
  ): ScanBudget =>
    new ScanBudget({ deadlineMs: 1_000, maxTotalBytes: 100, maxRequests: 2, ...options });

  it('gives no reason while each limit has room, and then the reason of the limit that is spent', () => {
    assert.equal(budgetOf().exhaustionReason, null);

    const clock = new FakeClock();
    const late = budgetOf({ now: clock.now });
    clock.advance(999);
    assert.equal(late.exhaustionReason, null);
    clock.advance(1);
    assert.equal(late.exhaustionReason, 'the 1000ms scan deadline was reached');

    const busy = budgetOf();
    busy.tryConsumeRequest();
    assert.equal(busy.exhaustionReason, null);
    busy.tryConsumeRequest();
    assert.equal(busy.exhaustionReason, 'the 2-request budget was spent');

    const full = budgetOf();
    full.reserveBytes(99);
    assert.equal(full.exhaustionReason, null);
    full.reserveBytes(1);
    assert.equal(full.exhaustionReason, 'the 100-byte response budget was spent');
  });

  it('gives the cancel as the reason, also when a limit is spent', () => {
    const controller = new AbortController();
    const cancelled = budgetOf({ signal: controller.signal, maxRequests: 0 });
    assert.equal(cancelled.aborted, false);
    assert.equal(cancelled.exhaustionReason, 'the 0-request budget was spent');
    controller.abort();
    assert.equal(cancelled.aborted, true);
    assert.equal(cancelled.exhaustionReason, 'the scan was cancelled');
  });

  it('counts a request only while no limit is spent', () => {
    const budget = budgetOf();
    assert.equal(budget.tryConsumeRequest(), true);
    assert.equal(budget.tryConsumeRequest(), true);
    assert.equal(budget.tryConsumeRequest(), false);
    assert.deepEqual(
      [budget.snapshot().requestsMade, budget.requestsRemaining, budget.exhausted],
      [2, 0, true],
    );

    const noBytes = budgetOf();
    noBytes.reserveBytes(100);
    assert.equal(noBytes.tryConsumeRequest(), false);
    assert.equal(noBytes.snapshot().requestsMade, 0);
  });

  it('grants a read no more than the bytes that are free, and frees the part that the read did not use', () => {
    const budget = budgetOf();
    assert.equal(budget.reserveBytes(60), 60);
    assert.equal(budget.bytesRemaining, 40);
    assert.equal(budget.reserveBytes(60), 40);
    assert.equal(budget.reserveBytes(60), 0);
    assert.equal(budget.exhausted, true);

    budget.settleBytes(60, 10);
    assert.equal(budget.bytesRemaining, 50);
    assert.equal(budget.exhausted, false);
    budget.settleBytes(40, 40);
    assert.deepEqual(
      [budget.snapshot().bytesRead, budget.bytesRemaining, budget.exhausted],
      [50, 50, false],
    );
  });

  it('grows a reservation up to the wanted total, and no more than the bytes that are free', () => {
    const budget = budgetOf();
    const first = budget.reserveBytes(10);
    assert.equal(budget.extendReservation(first, 30), 30);
    assert.equal(budget.bytesRemaining, 70);
    assert.equal(budget.extendReservation(30, 20), 30);
    assert.equal(budget.bytesRemaining, 70);
    assert.equal(budget.extendReservation(30, 500), 100);
    assert.equal(budget.bytesRemaining, 0);
  });

  it('throws when the reads are over the byte limit, and not at the limit', () => {
    const budget = budgetOf();
    budget.settleBytes(0, 100);
    assert.equal(budget.bytesRemaining, 0);
    assert.throws(
      () => {
        budget.settleBytes(0, 1);
      },
      (error: unknown) =>
        error instanceof BudgetExceededError &&
        error.message === 'scan read 101 bytes, over its 100-byte budget' &&
        JSON.stringify(error.details) === '{"bytesRead":101,"maxTotalBytes":100}',
    );
  });

  it('gives the time that passed and the time that is left, and never less than 0', () => {
    const clock = new FakeClock();
    const budget = budgetOf({ now: clock.now });
    clock.advance(400);
    assert.deepEqual([budget.elapsedMs, budget.remainingMs, budget.exhausted], [400, 600, false]);
    assert.equal(budget.timeoutFor(5_000), 600);
    assert.equal(budget.timeoutFor(200), 200);
    clock.advance(700);
    assert.deepEqual([budget.elapsedMs, budget.remainingMs, budget.exhausted], [1_100, 0, true]);
    assert.equal(budget.timeoutFor(5_000), 1);
  });

  it('counts each refusal', () => {
    const budget = budgetOf();
    assert.equal(budget.refusals, 0);
    budget.noteRefusal();
    budget.noteRefusal();
    assert.equal(budget.refusals, 2);
  });
});
