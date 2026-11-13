/**
 * The scan budget as a real ceiling.
 *
 * These are the discriminating versions of the limit tests: each one is built
 * so that it FAILS when the control it names is removed, rather than passing
 * because the workload never approached the limit.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { getEventListeners } from 'node:events';
import { fileURLToPath } from 'node:url';

import { build } from 'esbuild';
import { describe, it } from 'vitest';

import { AbortedError, DeadlineExceededError } from '../../src/errors.js';
import { ScanBudget } from '../../src/net/budget.js';
import { HttpClient } from '../../src/net/http-client.js';
import { UrlPolicy } from '../../src/net/url-policy.js';
import { FakeClock, stubResolver } from '../support/net.js';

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
    fetchImpl: options.fetchImpl as never,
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
    const fetchImpl = (async () => chunkedResponse(200, KILOBYTE)) as unknown as typeof fetch;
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

    // The cap assertion alone is satisfied by the bug it is here to catch:
    // if five of the six reads come back as SUCCESSFUL EMPTY documents, the
    // total is trivially under the cap and nothing downstream can tell that
    // the scanner declined to read them. Every response must be either a
    // complete read or an explicit budget failure -- never a silent fragment.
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
    const fetchImpl = (async () => chunkedResponse(100, KILOBYTE)) as unknown as typeof fetch;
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
    const fetchImpl = (async () => {
      started += 1;
      // The first two responses hold their bodies open; later ones do not.
      return started <= 2 ? chunkedResponse(4, KILOBYTE, held) : chunkedResponse(1, KILOBYTE);
    }) as unknown as typeof fetch;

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
      fetchImpl: (async () => new Response('never reached')) as never,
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

    const startedAt = Date.now();
    const response = await client.get('https://example.com/');
    const elapsed = Date.now() - startedAt;

    assert.equal(response.status, 0, 'a hung resolver must not produce a response');
    assert.ok(
      response.failure?.kind === 'timeout' || response.failure?.kind === 'aborted',
      `expected a timeout, got ${JSON.stringify(response.failure)}`,
    );
    assert.ok(elapsed < 1_000, `waited ${elapsed}ms on a 120ms request timeout`);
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
      fetchImpl: (async (_url: string, init: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => {
            const error = new Error('aborted');
            error.name = 'AbortError';
            reject(error);
          });
        })) as never,
      policy: new UrlPolicy({ resolve: stubResolver({}) }),
      budget,
      userAgent: 'honeyguide-test',
      requestTimeoutMs: 30_000,
      maxRetries: 0,
      random: () => 0,
      sleep: async () => undefined,
    });

    // Abort only after the request is genuinely under way.
    const pending = client.get('https://example.com/');
    setTimeout(() => {
      controller.abort();
    }, 20);

    const response = await pending;
    assert.equal(response.status, 0);
    assert.ok(
      response.failure?.kind === 'aborted' || response.failure?.kind === 'timeout',
      `expected cancellation, got ${JSON.stringify(response.failure)}`,
    );
  });

  it('cancels a response whose body stalls after the headers arrive', async () => {
    const stalled = new Promise<void>(() => {
      // deliberately never settles
    });
    const fetchImpl = (async () =>
      chunkedResponse(10, KILOBYTE, stalled)) as unknown as typeof fetch;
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

    const startedAt = Date.now();
    const response = await client.get('https://example.com/');
    const elapsed = Date.now() - startedAt;

    assert.ok(elapsed < 2_000, `a stalled body held the scan for ${elapsed}ms`);
    assert.ok(
      response.failure !== null || response.truncated,
      'a stalled body should end as a failure or a truncated read',
    );
  });
});

/** A transport that waits for the request signal and rejects with its reason, as fetch does. */
const fetchUntilAborted = (async (_url: string, init: RequestInit) =>
  new Promise<Response>((_resolve, reject) => {
    const signal = init.signal;
    if (signal === null || signal === undefined) return;
    signal.addEventListener('abort', () => {
      const reason: unknown = signal.reason;
      reject(reason instanceof Error ? reason : new Error(String(reason)));
    });
  })) as unknown as typeof fetch;

/** A resolver that never answers, so the address check waits until the budget stops it. */
const hungResolver = async (): Promise<string[]> => new Promise<string[]>(() => undefined);

function abortableClient(
  budget: ScanBudget,
  requestTimeoutMs: number,
  resolve: (hostname: string) => Promise<readonly string[]> = stubResolver({}),
): HttpClient {
  return new HttpClient({
    fetchImpl: fetchUntilAborted as never,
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

    clock.advance(40);
    const late = await client.get('https://example.com/late');
    assert.deepEqual(late.failure, {
      kind: 'budget',
      message: 'not requested: the 1000ms scan deadline was reached',
    });
  });

  it('reports a spent request budget as a budget failure', async () => {
    const budget = new ScanBudget({ deadlineMs: 30_000, maxTotalBytes: KILOBYTE, maxRequests: 1 });
    const client = abortableClient(budget, 20);

    await client.get('https://example.com/first');
    const second = await client.get('https://example.com/second');
    assert.deepEqual(second.failure, {
      kind: 'budget',
      message: 'not requested: the 1-request budget was spent',
    });
  });

  it('reports a caller abort as an abort, whatever reason the caller gave', async () => {
    const controller = new AbortController();
    const pending = abortableClient(cancellableBudget(controller.signal), 30_000).get(
      'https://example.com/',
    );
    setTimeout(() => {
      controller.abort('the user pressed stop');
    }, 20);

    const response = await pending;
    assert.deepEqual(response.failure, {
      kind: 'aborted',
      message: 'the scan was aborted by its caller',
    });
  });

  it('reports a caller abort during the address check as an abort', async () => {
    const controller = new AbortController();
    const client = abortableClient(cancellableBudget(controller.signal), 30_000, hungResolver);
    const pending = client.get('https://example.com/');
    setTimeout(() => {
      controller.abort(new Error('stop'));
    }, 20);

    const response = await pending;
    assert.deepEqual(response.failure, {
      kind: 'aborted',
      message: 'the scan was aborted by its caller',
    });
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
    timed.dispose();

    const controller = new AbortController();
    const request = cancellableBudget(controller.signal).signalForRequest(30_000);
    controller.abort('the user pressed stop');
    assert.ok(request.signal.reason instanceof AbortedError);
    request.dispose();
  });

  it('stops listening to the caller signal once a request is disposed', () => {
    // One caller signal can serve many scans and many requests in each. A
    // listener left on it for each one leaks, and past ten Node prints a warning.
    const controller = new AbortController();
    for (let scan = 0; scan < 3; scan += 1) {
      const budget = cancellableBudget(controller.signal);
      for (let request = 0; request < 3; request += 1) {
        budget.signalForRequest(30_000).dispose();
      }
    }
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  });

  it('fires its deadline even when nothing else keeps the process alive', async () => {
    // A caller hook can be a promise that holds no timer and no socket. The
    // deadline must then still end the wait, and Node must not exit in silence.
    const output = await raceInFreshProcess('new Promise(() => undefined)', 50);
    assert.equal(output, 'DeadlineExceededError');
  });

  it('lets the process exit as soon as the work settles', async () => {
    const startedAt = Date.now();
    const output = await raceInFreshProcess("Promise.resolve('settled')", 60_000);
    assert.equal(output, 'settled');
    assert.ok(Date.now() - startedAt < 10_000, 'a cleared request timer must not hold the process');
  });
});

/**
 * Run `ScanBudget.race` in a new Node process and return what it printed.
 *
 * Only a fresh process shows whether a timer keeps Node alive: the test
 * runner holds its own event loop open.
 */
async function raceInFreshProcess(work: string, limitMs: number): Promise<string> {
  const bundled = await build({
    stdin: {
      contents: [
        "import { ScanBudget } from './src/net/budget.ts';",
        'const budget = new ScanBudget({ deadlineMs: 120000, maxTotalBytes: 1, maxRequests: 1 });',
        `budget.race(${work}, 'hook', ${limitMs}).then(`,
        '  (value) => console.log(value),',
        '  (error) => console.log(error.name),',
        ');',
      ].join('\n'),
      resolveDir: fileURLToPath(new URL('../..', import.meta.url)),
      loader: 'ts',
    },
    bundle: true,
    format: 'esm',
    platform: 'node',
    write: false,
    logLevel: 'silent',
  });
  const code = bundled.outputFiles[0]?.text ?? '';
  const output = execFileSync(process.execPath, ['--input-type=module', '-e', code], {
    encoding: 'utf8',
    timeout: 30_000,
  });
  return output.trim();
}
