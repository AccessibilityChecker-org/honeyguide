/**
 * The outbound HTTP path: redirects revalidated hop by hop, streaming size
 * caps and aggregate budgets, and the scan deadline, retry policy, circuit
 * breaker and cancellation.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import { ScanBudget } from '../../src/net/budget.js';
import { HttpClient } from '../../src/net/http-client.js';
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
    sleep: async () => undefined,
  });
  return { client, budget, requests: stub.requests };
}

describe('HTTP client: redirects are revalidated', () => {
  it('refuses a redirect from a public origin into a private address', async () => {
    const { client } = harness((url) =>
      url === 'https://example.com/'
        ? { status: 302, headers: { location: 'http://169.254.169.254/latest/meta-data/' } }
        : { status: 200, chunks: ['SECRET CREDENTIALS'] },
    );
    const response = await client.get('https://example.com/');
    assert.equal(response.status, 0);
    assert.equal(response.failure?.kind, 'blocked');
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
    assert.equal(response.failure?.kind, 'blocked');
    assert.equal(response.redirectChain.length, 3);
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
    assert.match(response.failure?.message ?? '', /redirects/);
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

    // 200 bytes are left and the document is 400. Handing back half of it as a
    // successful response is worse than refusing: a check reading it states
    // something false about the site, and nothing downstream can tell that the
    // body was cut short by the scanner's own budget.
    const third = await client.get('https://example.com/three');
    assert.equal(third.failure?.kind, 'budget');
    assert.equal(third.ok, false);
    assert.match(third.failure?.message ?? '', /read only \d+ of up to 1000 bytes/);

    assert.equal(budget.bytesRemaining, 0);
    const fourth = await client.get('https://example.com/four');
    assert.equal(fourth.failure?.kind, 'budget');
  });

  it('reads a full body from a fetch stand-in that has no stream', async () => {
    // Byte claims are taken in 64 KiB slices and grown as the body arrives.
    // The streaming path grows them; this one -- node-fetch@2, a replay cache,
    // any wrapper implementing only `text()` -- did not, so every page over
    // 64 KiB came back as a budget failure with the budget almost untouched.
    const body = 'x'.repeat(300 * 1024);
    const textOnly = (async () => ({
      status: 200,
      url: 'https://example.com/',
      headers: new Headers({ 'content-type': 'text/html' }),
      body: null,
      text: async () => body,
    })) as unknown as typeof fetch;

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
    // The rule is about a body cut SHORT by the budget, not about a small
    // grant: a document that fits is complete and must be kept.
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
    const textOnly = (async () => ({
      status: 200,
      url: 'https://example.com/',
      headers: new Headers({ 'content-type': 'text/html' }),
      body: null,
      text: async () => {
        throw reset();
      },
    })) as unknown as typeof fetch;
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
    assert.match(late.failure?.message ?? '', /deadline/);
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
