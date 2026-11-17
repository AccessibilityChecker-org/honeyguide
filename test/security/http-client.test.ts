/**
 * The outbound HTTP path: redirects revalidated hop by hop, streaming size
 * caps and aggregate budgets, and the scan deadline, retry policy, circuit
 * breaker and cancellation.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import { AbortedError } from '../../src/errors.js';
import { ScanBudget } from '../../src/net/budget.js';
import { HttpClient, originOf } from '../../src/net/http-client.js';
import type { FetchLike } from '../../src/net/http-client.js';
import type { StubResponseSpec } from '../support/net.js';
import { FakeClock, stubFetch, stubResolver } from '../support/net.js';
import { UrlPolicy } from '../../src/net/url-policy.js';

const MEGABYTE = 1024 * 1024;

interface Harness {
  readonly client: HttpClient;
  readonly budget: ScanBudget;
  readonly requests: { url: string; method: string; redirect: string | undefined }[];
}

function harness(
  route: (url: string) => StubResponseSpec | undefined,
  overrides: {
    deadlineMs?: number;
    maxTotalBytes?: number;
    maxRequests?: number;
    defaultMaxBytes?: number;
    maxRetries?: number;
    circuitBreakerThreshold?: number;
    now?: () => number;
    signal?: AbortSignal;
    sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
    maxConcurrent?: number;
  } = {},
): Harness {
  const budget = new ScanBudget({
    deadlineMs: overrides.deadlineMs ?? 60_000,
    maxTotalBytes: overrides.maxTotalBytes ?? 32 * MEGABYTE,
    maxRequests: overrides.maxRequests ?? 100,
    ...(overrides.now === undefined ? {} : { now: overrides.now }),
    ...(overrides.signal === undefined ? {} : { signal: overrides.signal }),
  });
  const stub = stubFetch(route);
  const client = new HttpClient({
    fetchImpl: stub.fetch,
    policy: new UrlPolicy({ resolve: stubResolver({}) }),
    budget,
    userAgent: 'honeyguide-test',
    defaultMaxBytes: overrides.defaultMaxBytes ?? MEGABYTE,
    maxRetries: overrides.maxRetries ?? 1,
    circuitBreakerThreshold: overrides.circuitBreakerThreshold ?? 5,
    random: () => 0,
    sleep: overrides.sleep ?? (async () => undefined),
    ...(overrides.maxConcurrent === undefined ? {} : { maxConcurrent: overrides.maxConcurrent }),
    ...(overrides.now === undefined ? {} : { now: overrides.now }),
  });
  return { client, budget, requests: stub.requests };
}

describe('HTTP client: response headers', () => {
  it('keeps each Set-Cookie of a response', async () => {
    const headers = new Headers({ 'x-other': 'kept' });
    headers.append('set-cookie', 'first=1; Path=/');
    headers.append('set-cookie', 'second=2; Path=/');
    const client = new HttpClient({
      fetchImpl: async () => new Response('ok', { headers }),
      policy: new UrlPolicy({ resolve: stubResolver({}) }),
      budget: new ScanBudget({ deadlineMs: 60_000, maxTotalBytes: MEGABYTE, maxRequests: 5 }),
      userAgent: 'honeyguide-test',
    });
    const response = await client.get('https://example.com/');
    assert.equal(response.headers.text('set-cookie'), 'first=1; Path=/\nsecond=2; Path=/');
    assert.equal(response.headers.text('x-other'), 'kept');
  });
});

describe('HTTP client: redirects are revalidated', () => {
  it('refuses a redirect from a public origin into a private address', async () => {
    const { client } = harness((url) =>
      url === 'https://example.com/'
        ? { status: 302, headers: { location: 'http://169.254.169.254/latest/meta-data/' } }
        : { status: 200, chunks: ['SECRET CREDENTIALS'] },
    );
    const response = await client.get('https://example.com/');
    assert.equal(response.status, 0);
    assert.equal(response.failure?.kind, 'refused');
    assert.equal(response.failure?.reason, 'non-public-address');
    assert.equal(response.body, '');
  });

  it('refuses a private address several hops down a chain', async () => {
    const chain: Record<string, string> = {
      'https://example.com/': 'https://example.com/one',
      'https://example.com/one': 'https://example.com/two',
      'https://example.com/two': 'http://10.0.0.5/admin',
    };
    const { client } = harness((url) => {
      const next = chain[url];
      return next === undefined
        ? { status: 200, chunks: ['internal'] }
        : { status: 302, headers: { location: next } };
    });
    const response = await client.get('https://example.com/');
    assert.equal(response.failure?.kind, 'refused');
    assert.equal(response.redirectChain.length, 3);
  });

  it('refuses a redirect out of the origins that the request allows', async () => {
    const { client, requests } = harness((url) =>
      url === 'https://example.com/mcp'
        ? { status: 307, headers: { location: 'https://elsewhere.example/mcp' } }
        : { status: 200, chunks: ['a different server'] },
    );
    const response = await client.get('https://example.com/mcp', {
      allowedOrigins: ['https://example.com'],
    });
    assert.equal(response.failure?.kind, 'refused');
    assert.equal(response.failure?.reason, 'outside-request-origin');
    assert.equal(response.body, '');
    assert.deepEqual(
      requests.map((request) => request.url),
      ['https://example.com/mcp'],
    );
  });

  it('never delegates redirect following to the fetch implementation', async () => {
    const { client, requests } = harness(() => ({ status: 200, chunks: ['ok'] }));
    await client.get('https://example.com/');
    assert.equal(requests[0]?.redirect, 'manual');
  });

  it('follows an allowed public redirect and reports the final URL', async () => {
    const { client } = harness((url) =>
      url === 'https://example.com/'
        ? { status: 301, headers: { location: 'https://www.example.com/' } }
        : { status: 200, chunks: ['landed'] },
    );
    const response = await client.get('https://example.com/');
    assert.equal(response.status, 200);
    assert.equal(response.body, 'landed');
    assert.deepEqual([...response.redirectChain], ['https://www.example.com/']);
  });

  it('stops after the redirect limit rather than looping', async () => {
    let hop = 0;
    const { client } = harness(() => {
      hop += 1;
      return { status: 302, headers: { location: `https://example.com/${hop}` } };
    });
    const response = await client.get('https://example.com/');
    assert.equal(response.failure?.kind, 'network');
  });
});

describe('HTTP client: response size limits', () => {
  it('caps a chunked body that declares no Content-Length', async () => {
    const { client } = harness(() => ({ chunks: ['a'.repeat(500), 'b'.repeat(500)] }), {
      defaultMaxBytes: 600,
    });
    const response = await client.get('https://example.com/');
    assert.equal(response.byteLength, 600);
    assert.equal(response.truncated, true);
    assert.equal(response.body.length, 600);
  });

  it('ignores a Content-Length that lies about the body size', async () => {
    const { client } = harness(
      () => ({
        headers: { 'content-length': '10' },
        chunks: ['x'.repeat(5000)],
      }),
      { defaultMaxBytes: 1000 },
    );
    const response = await client.get('https://example.com/');
    assert.equal(response.byteLength, 1000);
    assert.equal(response.truncated, true);
  });

  it('terminates on an endless stream by cancelling the reader at the cap', async () => {
    const { client } = harness(() => ({ infinite: true }), { defaultMaxBytes: 4096 });
    const response = await client.get('https://example.com/');
    assert.equal(response.byteLength, 4096);
    assert.equal(response.truncated, true);
  });

  it('counts bytes, not characters, for multi-byte UTF-8', async () => {
    // '€' is three bytes. A ten-byte cap must stop inside the fourth character.
    const { client } = harness(() => ({ chunks: ['€'.repeat(20)] }), { defaultMaxBytes: 10 });
    const response = await client.get('https://example.com/');
    assert.equal(response.byteLength, 10);
    assert.equal(response.truncated, true);
    assert.ok(response.body.length < 20, 'decoded text should be shorter than the source');
  });

  it('enforces an aggregate byte budget across separate requests', async () => {
    const { client, budget } = harness(() => ({ chunks: ['y'.repeat(400)] }), {
      defaultMaxBytes: 1000,
      maxTotalBytes: 1000,
    });
    const first = await client.get('https://example.com/one');
    const second = await client.get('https://example.com/two');
    assert.equal(first.byteLength, 400);
    assert.equal(second.byteLength, 400);

    // 200 bytes are left and the document is 400. Half of it as a successful response is worse than
    // a refusal: a check that reads it states something false about the site.
    const third = await client.get('https://example.com/three');
    assert.equal(third.failure?.kind, 'budget');
    assert.equal(third.ok, false);

    assert.equal(budget.bytesRemaining, 0);
    const fourth = await client.get('https://example.com/four');
    assert.equal(fourth.failure?.kind, 'budget');
  });

  it('reads a full body from a fetch stand-in that has no stream', async () => {
    // The client claims bytes in slices of 64 KiB and grows the claim while the body arrives. This
    // path has only `text()` (node-fetch@2, a replay cache), and must grow the claim too: a page
    // over 64 KiB must not come back as a budget failure.
    const body = 'x'.repeat(300 * 1024);
    const textOnly: FetchLike = async () => ({
      status: 200,
      url: 'https://example.com/',
      headers: new Headers({ 'content-type': 'text/html' }),
      body: null,
      text: async () => body,
    });

    const budget = new ScanBudget({
      deadlineMs: 60_000,
      maxTotalBytes: 32 * 1024 * 1024,
      maxRequests: 10,
    });
    const client = new HttpClient({
      fetchImpl: textOnly,
      policy: new UrlPolicy({ resolve: stubResolver({}) }),
      budget,
      userAgent: 'honeyguide-test',
      defaultMaxBytes: 2 * 1024 * 1024,
      maxRetries: 0,
      random: () => 0,
      sleep: async () => undefined,
    });

    const response = await client.get('https://example.com/');
    assert.equal(response.failure, null);
    assert.equal(response.ok, true);
    assert.equal(response.byteLength, body.length);
    assert.equal(response.truncated, false);
    assert.equal(response.body.length, body.length);

    // And the caller's own cap is still the ceiling on that path.
    const capped = await client.get('https://example.com/', { maxBytes: 1024 });
    assert.equal(capped.truncated, true);
    assert.equal(capped.byteLength, 1024);
  });

  it('keeps a response that fits in what the budget has left', async () => {
    // The rule is about a body that the budget cut, not about a small grant: a document that fits
    // is complete and stays.
    const { client } = harness(() => ({ chunks: ['y'.repeat(150)] }), {
      defaultMaxBytes: 1000,
      maxTotalBytes: 1000,
    });
    await client.get('https://example.com/one');
    await client.get('https://example.com/two');
    const third = await client.get('https://example.com/three');
    assert.equal(third.failure, null);
    assert.equal(third.byteLength, 150);
    assert.equal(third.truncated, false);
  });

  it('reads no body for a HEAD request', async () => {
    const { client } = harness(() => ({ chunks: ['should not be read'] }));
    const response = await client.head('https://example.com/sitemap.xml');
    assert.equal(response.body, '');
    assert.equal(response.byteLength, 0);
  });
});

describe('HTTP client: a body read error', () => {
  const reset = (): Error => Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });

  it('reports a connection reset during a streamed body as a network failure', async () => {
    const { client, budget } = harness(
      () => ({ chunks: ['<html><body>partial'], bodyError: reset() }),
      { maxRetries: 0, maxTotalBytes: 1000 },
    );
    const response = await client.get('https://example.com/');
    assert.equal(response.ok, false);
    assert.equal(response.status, 0);
    assert.equal(response.failure?.kind, 'network');
    assert.match(response.failure?.message ?? '', /ECONNRESET/);
    assert.equal(response.body, '');
    assert.equal(budget.bytesRemaining, 1000 - '<html><body>partial'.length);
  });

  it('reports a failed read on a fetch stand-in without a stream as a network failure', async () => {
    const textOnly: FetchLike = async () => ({
      status: 200,
      url: 'https://example.com/',
      headers: new Headers({ 'content-type': 'text/html' }),
      body: null,
      text: async () => {
        throw reset();
      },
    });
    const client = new HttpClient({
      fetchImpl: textOnly,
      policy: new UrlPolicy({ resolve: stubResolver({}) }),
      budget: new ScanBudget({ deadlineMs: 60_000, maxTotalBytes: MEGABYTE, maxRequests: 10 }),
      userAgent: 'honeyguide-test',
      defaultMaxBytes: MEGABYTE,
      maxRetries: 0,
      random: () => 0,
      sleep: async () => undefined,
    });
    const response = await client.get('https://example.com/');
    assert.equal(response.ok, false);
    assert.equal(response.status, 0);
    assert.equal(response.failure?.kind, 'network');
    assert.equal(response.body, '');
  });

  it('reports a read that is not done and has no chunk as a network failure', async () => {
    const reads = [{ done: false, value: new TextEncoder().encode('<html><body>partial') }];
    const brokenStream: FetchLike = async () => ({
      status: 200,
      url: 'https://example.com/',
      headers: new Headers({ 'content-type': 'text/html' }),
      body: {
        getReader: () => ({
          read: async () => reads.shift() ?? { done: false },
          cancel: async () => undefined,
          releaseLock: () => undefined,
        }),
        cancel: async () => undefined,
      },
      text: async () => '',
    });
    const client = new HttpClient({
      fetchImpl: brokenStream,
      policy: new UrlPolicy({ resolve: stubResolver({}) }),
      budget: new ScanBudget({ deadlineMs: 60_000, maxTotalBytes: MEGABYTE, maxRequests: 10 }),
      userAgent: 'honeyguide-test',
      defaultMaxBytes: MEGABYTE,
      maxRetries: 0,
      random: () => 0,
      sleep: async () => undefined,
    });
    const response = await client.get('https://example.com/');
    assert.equal(response.ok, false);
    assert.equal(response.failure?.kind, 'network');
    assert.equal(response.body, '');
  });

  it('retries a body read error like any other network failure', async () => {
    let attempt = 0;
    const { client } = harness(
      () => {
        attempt += 1;
        return attempt === 1
          ? { chunks: ['partial'], bodyError: reset() }
          : { chunks: ['complete'] };
      },
      { maxRetries: 1 },
    );
    const response = await client.get('https://example.com/');
    assert.equal(response.failure, null);
    assert.equal(response.body, 'complete');
    assert.equal(attempt, 2);
  });
});

describe('HTTP client: deadlines, retries and breakers', () => {
  it('makes no further requests once the scan deadline passes', async () => {
    const clock = new FakeClock();
    const { client, requests } = harness(() => ({ chunks: ['ok'] }), {
      deadlineMs: 1000,
      now: clock.now,
    });
    await client.get('https://example.com/one');
    clock.advance(1500);
    const late = await client.get('https://example.com/two');
    assert.equal(late.failure?.kind, 'budget');
    assert.equal(requests.length, 1);
  });

  it('honours a request-count budget', async () => {
    const { client, requests } = harness(() => ({ chunks: ['ok'] }), { maxRequests: 2 });
    await client.get('https://example.com/one');
    await client.get('https://example.com/two');
    const third = await client.get('https://example.com/three');
    assert.equal(third.failure?.kind, 'budget');
    assert.equal(requests.length, 2);
  });

  it('retries a transport failure exactly once', async () => {
    let calls = 0;
    const { client } = harness(() => {
      calls += 1;
      return calls === 1 ? { throws: new Error('ECONNRESET') } : { chunks: ['recovered'] };
    });
    const response = await client.get('https://example.com/');
    assert.equal(response.body, 'recovered');
    assert.equal(calls, 2);
  });

  it('says how many attempts failed, so a timeout in the message matches the wait', async () => {
    const { client } = harness(() => ({ throws: new Error('ECONNRESET') }));
    const retried = await client.get('https://example.com/');
    assert.match(retried.failure?.message ?? '', /ECONNRESET; 2 attempts$/);
    const single = await client.get('https://example.com/', { noRetry: true });
    assert.match(single.failure?.message ?? '', /ECONNRESET$/);
  });

  it('does not retry a 404', async () => {
    let calls = 0;
    const { client } = harness(() => {
      calls += 1;
      return { status: 404, chunks: ['nope'] };
    });
    const response = await client.get('https://example.com/missing');
    assert.equal(response.status, 404);
    assert.equal(calls, 1);
  });

  it('retries a 503 but not indefinitely', async () => {
    let calls = 0;
    const { client } = harness(() => {
      calls += 1;
      return { status: 503, chunks: ['busy'] };
    });
    const response = await client.get('https://example.com/');
    assert.equal(response.status, 503);
    assert.equal(calls, 2, 'one attempt plus one retry');
  });

  it('abandons an origin after repeated transport failures', async () => {
    let calls = 0;
    const { client } = harness(
      () => {
        calls += 1;
        return { throws: new Error('ECONNREFUSED') };
      },
      { circuitBreakerThreshold: 2, maxRetries: 0 },
    );

    await client.get('https://dead.example/one');
    await client.get('https://dead.example/two');
    const third = await client.get('https://dead.example/three');
    assert.equal(third.failure?.kind, 'circuit-open');
    assert.equal(calls, 2, 'no request is sent once the breaker is open');
  });

  it('stops immediately when the caller aborts', async () => {
    const controller = new AbortController();
    const { client, requests } = harness(() => ({ chunks: ['ok'] }), {
      signal: controller.signal,
    });
    controller.abort();
    const response = await client.get('https://example.com/');
    assert.equal(response.failure?.kind, 'aborted');
    assert.equal(requests.length, 0);
  });
});

describe('HTTP client: HTTP 429 rate limiting', () => {
  function counting(route: (call: number) => StubResponseSpec): {
    route: () => StubResponseSpec;
    calls: () => number;
  } {
    let calls = 0;
    return {
      route: () => {
        calls += 1;
        return route(calls);
      },
      calls: () => calls,
    };
  }

  it('retries a 429 once after its Retry-After time and returns the real answer', async () => {
    const waits: number[] = [];
    const server = counting((call) =>
      call === 1
        ? { status: 429, headers: { 'retry-after': '2' } }
        : { status: 200, chunks: ['# llms.txt'] },
    );
    const { client } = harness(server.route, {
      sleep: async (ms) => {
        waits.push(ms);
      },
    });
    const response = await client.get('https://example.com/llms.txt');
    assert.equal(response.status, 200);
    assert.equal(response.body, '# llms.txt');
    assert.equal(response.failure, null);
    assert.equal(server.calls(), 2);
    assert.deepEqual(waits, [2_000]);
  });

  it('reads a Retry-After HTTP date', async () => {
    const clock = new FakeClock();
    const waits: number[] = [];
    const retryAt = new Date(clock.now() + 3_000).toUTCString();
    const server = counting((call) =>
      call === 1
        ? { status: 429, headers: { 'retry-after': retryAt } }
        : { status: 200, chunks: ['ok'] },
    );
    const { client } = harness(server.route, {
      now: clock.now,
      sleep: async (ms) => {
        waits.push(ms);
      },
    });
    const response = await client.get('https://example.com/');
    assert.equal(response.status, 200);
    assert.equal(waits.length, 1);
    assert.ok(waits[0] !== undefined && waits[0] > 2_000 && waits[0] <= 3_000, String(waits[0]));
  });

  it('marks a second 429 as a rate-limited failure and keeps the status', async () => {
    const server = counting(() => ({ status: 429, chunks: ['slow down'] }));
    const { client } = harness(server.route);
    const response = await client.get('https://example.com/llms.txt');
    assert.equal(response.status, 429);
    assert.equal(response.ok, false);
    assert.equal(response.failure?.kind, 'rate-limited');
    assert.equal(server.calls(), 2, 'one attempt plus one retry');
    assert.equal(client.rateLimited, 1);
  });

  it('retries a 429 only once, even when more retries are allowed', async () => {
    const server = counting(() => ({ status: 429 }));
    const { client } = harness(server.route, { maxRetries: 3 });
    const response = await client.get('https://example.com/');
    assert.equal(response.failure?.kind, 'rate-limited');
    assert.equal(server.calls(), 2);
  });

  it('does not wait for a Retry-After longer than the cap', async () => {
    const waits: number[] = [];
    const server = counting(() => ({ status: 429, headers: { 'retry-after': '3600' } }));
    const { client } = harness(server.route, {
      sleep: async (ms) => {
        waits.push(ms);
      },
    });
    const response = await client.get('https://example.com/');
    assert.equal(response.failure?.kind, 'rate-limited');
    assert.equal(server.calls(), 1, 'no retry when the wait is too long');
    assert.deepEqual(waits, []);
  });

  it('does not wait for a Retry-After past the scan deadline', async () => {
    const clock = new FakeClock();
    const waits: number[] = [];
    const server = counting(() => {
      clock.advance(9_000);
      return { status: 429, headers: { 'retry-after': '2' } };
    });
    const { client } = harness(server.route, {
      deadlineMs: 10_000,
      now: clock.now,
      sleep: async (ms) => {
        waits.push(ms);
      },
    });
    const response = await client.get('https://example.com/');
    assert.equal(response.failure?.kind, 'rate-limited');
    assert.equal(server.calls(), 1);
    assert.deepEqual(waits, []);
  });

  it('retries a 429 without Retry-After after the normal backoff', async () => {
    const waits: number[] = [];
    const server = counting((call) =>
      call === 1 ? { status: 429 } : { status: 200, chunks: ['ok'] },
    );
    const { client } = harness(server.route, {
      sleep: async (ms) => {
        waits.push(ms);
      },
    });
    const response = await client.get('https://example.com/');
    assert.equal(response.status, 200);
    assert.equal(server.calls(), 2);
    // The first backoff window is 200 ms; `random: () => 0` takes its lower half.
    assert.deepEqual(waits, [100]);
  });

  it('does not retry a 429 for a request that asks for no retry', async () => {
    const server = counting(() => ({ status: 429 }));
    const { client } = harness(server.route);
    const response = await client.get('https://example.com/', { noRetry: true });
    assert.equal(response.failure?.kind, 'rate-limited');
    assert.equal(server.calls(), 1);
  });

  it('stops the Retry-After wait when the caller aborts', async () => {
    const controller = new AbortController();
    const server = counting(() => ({ status: 429, headers: { 'retry-after': '2' } }));
    const { client } = harness(server.route, {
      signal: controller.signal,
      sleep: async (_ms, signal) => {
        controller.abort();
        assert.equal(signal?.aborted, true, 'the wait receives the scan signal');
      },
    });
    const response = await client.get('https://example.com/');
    assert.equal(server.calls(), 1, 'nothing is sent after the abort');
    assert.equal(response.failure?.kind, 'aborted');
  });

  it('frees its concurrency slot while it waits for Retry-After', async () => {
    const sent: string[] = [];
    let busyCalls = 0;
    let sentDuringWait = false;
    const { client } = harness(
      (url) => {
        const path = new URL(url).pathname;
        sent.push(path);
        if (path !== '/busy') return { status: 200, chunks: ['ok'] };
        busyCalls += 1;
        return busyCalls === 1
          ? { status: 429, headers: { 'retry-after': '1' } }
          : { status: 200, chunks: ['ok'] };
      },
      {
        maxConcurrent: 1,
        sleep: async () => {
          await new Promise((resolve) => setTimeout(resolve, 20));
          sentDuringWait = sent.includes('/other');
        },
      },
    );
    const [busy, other] = await Promise.all([
      client.get('https://example.com/busy'),
      client.get('https://example.com/other'),
    ]);
    assert.equal(busy.status, 200);
    assert.equal(other.status, 200);
    assert.equal(sentDuringWait, true, 'the other request waited behind a sleeping retry');
  });
});

describe('HTTP client: the method of the request after a redirect', () => {
  const TARGET = 'https://example.com/target';

  async function methodsAfter(
    status: number,
    send: (client: HttpClient) => Promise<unknown>,
  ): Promise<{ method: string; body: string | undefined }[]> {
    const stub = stubFetch((url) =>
      url === TARGET ? { chunks: ['done'] } : { status, headers: { location: '/target' } },
    );
    const client = new HttpClient({
      fetchImpl: stub.fetch,
      policy: new UrlPolicy({ resolve: stubResolver({}) }),
      budget: new ScanBudget({ deadlineMs: 60_000, maxTotalBytes: MEGABYTE, maxRequests: 10 }),
      userAgent: 'honeyguide-test',
    });
    await send(client);
    return stub.requests.map(({ method, body }) => ({ method, body }));
  }

  const post = (client: HttpClient): Promise<unknown> =>
    client.postJson('https://example.com/start', { a: 1 });

  it.each([301, 302, 303])('sends a GET with no body after a POST gets %i', async (status) => {
    assert.deepEqual(await methodsAfter(status, post), [
      { method: 'POST', body: '{"a":1}' },
      { method: 'GET', body: undefined },
    ]);
  });

  it.each([307, 308])('sends the POST and its body again after a POST gets %i', async (status) => {
    assert.deepEqual(await methodsAfter(status, post), [
      { method: 'POST', body: '{"a":1}' },
      { method: 'POST', body: '{"a":1}' },
    ]);
  });

  it('keeps a HEAD request a HEAD request after 302, and makes it a GET after 303', async () => {
    const head = (client: HttpClient): Promise<unknown> => client.head('https://example.com/start');
    assert.deepEqual(
      (await methodsAfter(302, head)).map((request) => request.method),
      ['HEAD', 'HEAD'],
    );
    assert.deepEqual(
      (await methodsAfter(303, head)).map((request) => request.method),
      ['HEAD', 'GET'],
    );
  });
});

describe('HTTP client: a response that is no redirect', () => {
  it('does not follow a Location header on a 200 response', async () => {
    const { client, requests } = harness(() => ({
      status: 200,
      headers: { location: 'https://example.com/other' },
      chunks: ['page'],
    }));
    const response = await client.get('https://example.com/');
    assert.equal(response.body, 'page');
    assert.equal(requests.length, 1);
  });

  it.each([
    ['no Location header', {}],
    ['an empty Location header', { location: '' }],
    ['a Location header that is no URL', { location: 'http://[bad' }],
  ])('gives the 302 response itself when it has %s', async (_what, headers) => {
    const { client, requests } = harness(() => ({ status: 302, headers, chunks: ['moved'] }));
    const response = await client.get('https://example.com/');
    assert.equal(response.status, 302);
    assert.equal(response.ok, false);
    assert.equal(response.failure, null);
    assert.deepEqual(response.redirectChain, []);
    assert.equal(requests.length, 1);
  });

  it.each([
    [200, true],
    [204, true],
    [299, true],
    [300, false],
    [304, false],
    [404, false],
  ])('counts status %i as ok: %s', async (status, ok) => {
    const { client } = harness(() => ({ status }));
    assert.equal((await client.get('https://example.com/')).ok, ok);
  });

  it('reads a full body of 300 KiB for status 200, and the first 256 KiB for status 404', async () => {
    const body = 'x'.repeat(300 * 1024);
    const found = harness(() => ({ status: 200, chunks: [body] }));
    const whole = await found.client.get('https://example.com/');
    assert.equal(whole.byteLength, 300 * 1024);
    assert.equal(whole.truncated, false);

    const missing = harness(() => ({ status: 404, chunks: [body] }));
    const cut = await missing.client.get('https://example.com/');
    assert.equal(cut.byteLength, 256 * 1024);
    assert.equal(cut.truncated, true);
    assert.equal(cut.failure, null);
  });

  it('does not mark a HEAD response as cut, where a GET of the same body is cut', async () => {
    const { client } = harness(() => ({ status: 200, chunks: ['x'.repeat(2048)] }), {
      defaultMaxBytes: 1024,
    });
    assert.equal((await client.head('https://example.com/')).truncated, false);
    assert.equal((await client.get('https://example.com/')).truncated, true);
  });
});

describe('HTTP client: a request that the client does not send counts as a refusal', () => {
  it('counts a request to an origin that the client abandoned', async () => {
    const { client, budget } = harness(() => ({ throws: new Error('ECONNREFUSED') }), {
      circuitBreakerThreshold: 1,
      maxRetries: 0,
    });
    await client.get('https://dead.example/one');
    assert.equal(budget.refusals, 0);
    const second = await client.get('https://dead.example/two');
    assert.equal(second.failure?.kind, 'circuit-open');
    assert.match(second.failure.message, /after 1 consecutive failures$/);
    assert.equal(budget.refusals, 1);
  });

  it('counts a redirect out of the origins that the request allows, and names the origin', async () => {
    const { client, budget } = harness(() => ({
      status: 307,
      headers: { location: 'https://elsewhere.example/mcp' },
    }));
    const response = await client.get('https://example.com/mcp', {
      allowedOrigins: ['https://example.com'],
    });
    assert.equal(
      response.failure?.message,
      'refusing to follow this request to https://elsewhere.example: outside the origins it was authorised for',
    );
    assert.equal(budget.refusals, 1);
  });

  it('counts a request to a private address', async () => {
    const { client, budget } = harness(() => ({ chunks: ['secret'] }));
    const response = await client.get('http://127.0.0.1/admin');
    assert.equal(response.failure?.kind, 'refused');
    assert.equal(budget.refusals, 1);
  });

  it('counts a request after the request budget is spent, and says which budget', async () => {
    const { client, budget } = harness(() => ({ chunks: ['ok'] }), { maxRequests: 1 });
    await client.get('https://example.com/one');
    const second = await client.get('https://example.com/two');
    assert.equal(second.failure?.kind, 'budget');
    assert.match(second.failure.message, /^not requested: .*request/);
    assert.equal(budget.refusals, 1);
  });

  it('counts a body that the byte budget cut, and does not count a body that the cap cut', async () => {
    const body = 'x'.repeat(200 * 1024);
    const short = harness(() => ({ chunks: [body] }), { maxTotalBytes: 100 * 1024 });
    const starved = await short.client.get('https://example.com/');
    assert.equal(starved.failure?.kind, 'budget');
    assert.equal(
      starved.failure.message,
      'read only 102400 of up to 1048576 bytes: the 102400-byte response budget was spent',
    );
    assert.equal(short.budget.refusals, 1);

    const capped = harness(() => ({ chunks: [body] }), { defaultMaxBytes: 100 * 1024 });
    const cut = await capped.client.get('https://example.com/');
    assert.equal(cut.failure, null);
    assert.equal(cut.truncated, true);
    assert.equal(capped.budget.refusals, 0);
  });
});

describe('HTTP client: when a request gets another attempt', () => {
  function failing(spec: StubResponseSpec): { route: () => StubResponseSpec; calls: () => number } {
    let calls = 0;
    return {
      route: () => {
        calls += 1;
        return spec;
      },
      calls: () => calls,
    };
  }

  it('retries a 503 two times when two retries are allowed', async () => {
    const server = failing({ status: 503 });
    const { client } = harness(server.route, { maxRetries: 2 });
    const response = await client.get('https://example.com/');
    assert.equal(response.status, 503);
    assert.equal(server.calls(), 3);
  });

  it('retries a transport failure one time by default, and reads 2 MiB of a body by default', async () => {
    const server = failing({ throws: new Error('ECONNRESET') });
    const stub = stubFetch(server.route);
    const defaults = (fetchImpl: typeof stub.fetch): HttpClient =>
      new HttpClient({
        fetchImpl,
        policy: new UrlPolicy({ resolve: stubResolver({}) }),
        budget: new ScanBudget({
          deadlineMs: 60_000,
          maxTotalBytes: 8 * MEGABYTE,
          maxRequests: 10,
        }),
        userAgent: 'honeyguide-test',
        sleep: async () => undefined,
      });
    await defaults(stub.fetch).get('https://example.com/');
    assert.equal(server.calls(), 2);

    const large = stubFetch(() => ({ chunks: ['x'.repeat(2 * MEGABYTE + 1)] }));
    const response = await defaults(large.fetch).get('https://example.com/');
    assert.equal(response.byteLength, 2 * MEGABYTE);
    assert.equal(response.truncated, true);
  });

  it('says why a 429 gets no more attempts', async () => {
    const twice = harness(failing({ status: 429 }).route);
    assert.match(
      (await twice.client.get('https://example.com/')).failure?.message ?? '',
      /it answered HTTP 429 again after one retry/,
    );
    const noRetry = harness(failing({ status: 429 }).route);
    assert.match(
      (await noRetry.client.get('https://example.com/', { noRetry: true })).failure?.message ?? '',
      /retries are off for this request/,
    );
    const longWait = harness(failing({ status: 429, headers: { 'retry-after': '6' } }).route);
    assert.match(
      (await longWait.client.get('https://example.com/')).failure?.message ?? '',
      /its Retry-After of 6000ms is longer than the 5000ms the scan waits/,
    );
  });

  it('waits for a Retry-After of 5 seconds, and not for one of 6 seconds', async () => {
    const waitsFor = async (seconds: number): Promise<number[]> => {
      const waits: number[] = [];
      const server = failing({ status: 429, headers: { 'retry-after': String(seconds) } });
      const { client } = harness(server.route, {
        sleep: async (ms) => {
          waits.push(ms);
        },
      });
      await client.get('https://example.com/');
      return waits;
    };
    assert.deepEqual(await waitsFor(5), [5_000]);
    assert.deepEqual(await waitsFor(6), []);
  });

  it('does not wait for a Retry-After that ends at the scan deadline', async () => {
    const waitsWith = async (deadlineMs: number): Promise<number[]> => {
      const clock = new FakeClock();
      const waits: number[] = [];
      const { client } = harness(failing({ status: 429, headers: { 'retry-after': '2' } }).route, {
        now: clock.now,
        deadlineMs,
        sleep: async (ms) => {
          waits.push(ms);
        },
      });
      await client.get('https://example.com/');
      return waits;
    };
    assert.deepEqual(await waitsWith(2_000), []);
    assert.deepEqual(await waitsWith(2_001), [2_000]);
  });

  it('forgets the failures of an origin after a request that got an answer', async () => {
    let fail = true;
    let calls = 0;
    const { client } = harness(
      () => {
        calls += 1;
        return fail ? { throws: new Error('ECONNREFUSED') } : { chunks: ['ok'] };
      },
      { circuitBreakerThreshold: 2, maxRetries: 0 },
    );
    await client.get('https://flaky.example/1');
    fail = false;
    await client.get('https://flaky.example/2');
    fail = true;
    await client.get('https://flaky.example/3');
    fail = false;
    const fourth = await client.get('https://flaky.example/4');
    assert.equal(fourth.body, 'ok');
    assert.equal(calls, 4);
  });
});

describe('HTTP client: small rules of one request', () => {
  it('sends a GET when the caller gives no method', async () => {
    const { client, requests } = harness(() => ({ chunks: ['ok'] }));
    await client.request('https://example.com/');
    assert.deepEqual(
      requests.map((request) => request.method),
      ['GET'],
    );
  });

  it('refuses the request after a redirect when the first request spent the request budget', async () => {
    const { client, budget, requests } = harness(
      (url) =>
        url.endsWith('/start')
          ? { status: 302, headers: { location: '/next' } }
          : { chunks: ['next'] },
      { maxRequests: 1 },
    );
    const response = await client.get('https://example.com/start');
    assert.equal(response.failure?.kind, 'budget');
    assert.equal(response.failure.message, 'not requested: the 1-request budget was spent');
    assert.equal(requests.length, 1);
    assert.equal(budget.refusals, 1);
  });

  it('says that the retries are spent when a 429 comes after a retry of another failure', async () => {
    let calls = 0;
    const { client } = harness(() => {
      calls += 1;
      return { status: calls === 1 ? 503 : 429 };
    });
    const response = await client.get('https://example.com/');
    assert.equal(
      response.failure?.message,
      'rate limited (HTTP 429): this request used all its retries',
    );
    assert.equal(calls, 2);
  });

  it('reports an abort error that carries the cancel of the caller as an abort, and each other abort error as a timeout', async () => {
    const abortError = (cause?: unknown): Error =>
      Object.assign(new Error('This operation was aborted', { cause }), { name: 'AbortError' });
    const cancelled = harness(() => ({ throws: abortError(new AbortedError()) }), {
      maxRetries: 0,
    });
    assert.deepEqual((await cancelled.client.get('https://example.com/')).failure, {
      kind: 'aborted',
      message: new AbortedError().message,
    });
    const timedOut = harness(() => ({ throws: abortError() }), { maxRetries: 0 });
    assert.deepEqual((await timedOut.client.get('https://example.com/')).failure, {
      kind: 'timeout',
      message: 'request timed out',
    });
  });

  it('reads a body as UTF-8 when the response names a charset that the runtime does not know', async () => {
    const { client } = harness(() => ({
      headers: { 'content-type': 'text/html; charset=no-such-charset' },
      chunks: ['café'],
    }));
    assert.equal((await client.get('https://example.com/')).body, 'café');
  });

  it('reads a response header by each case of its name', async () => {
    const { client } = harness(() => ({ headers: { 'X-Robots-Tag': 'noindex' }, chunks: ['ok'] }));
    const { headers } = await client.get('https://example.com/');
    assert.equal(headers.get('x-robots-tag'), 'noindex');
    assert.equal(headers.get('X-ROBOTS-TAG'), 'noindex');
  });

  it('gives the origin of a URL, and null for a text that is no URL', () => {
    assert.equal(originOf('https://example.com:8443/a?b#c'), 'https://example.com:8443');
    assert.equal(originOf('example.com/a'), null);
  });
});
