/**
 * A scan that its caller aborts rejects with `ABORTED`, at each phase of the scan.
 *
 * The abort leaves requests unsent, so without its own code the scan fails as
 * an unreachable site or as a spent budget, or gives a report of what is left.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import { AbortedError } from '../../src/index.js';
import { checkReadiness, scanOrigin, scanPage } from '../../src/readiness/index.js';
import type { ReadinessOptions } from '../../src/readiness/index.js';
import { GOOD_ROUTES } from '../support/fixtures.js';
import { stubResolver, stubResponse } from '../support/net.js';
import { routedFetch } from '../support/readiness.js';

const SITE = 'https://store.example';

/** The longest time an aborted scan may take to reject. Each limit of the scan is far above it. */
const PROMPT_MS = 1_000;

/** Waits for the request signal, as a connection that is still open does. */
function untilAborted(init: RequestInit, reject: (reason: unknown) => void): void {
  init.signal?.addEventListener('abort', () => {
    reject(init.signal?.reason);
  });
}

const neverConnects = (async (_url: string, init: RequestInit) =>
  new Promise<Response>((_resolve, reject) => {
    untilAborted(init, reject);
  })) as unknown as typeof fetch;

/** Run a scan that `during` aborts, and return the rejection. */
async function abortedScan(
  options: ReadinessOptions,
  during: (controller: AbortController) => ReadinessOptions = () => ({}),
): Promise<unknown> {
  const controller = new AbortController();
  const startedAt = Date.now();
  const error = await checkReadiness(SITE, {
    fetch: routedFetch(GOOD_ROUTES).fetch,
    resolveDns: stubResolver({}),
    signal: controller.signal,
    ...options,
    ...during(controller),
  }).then(
    (report) => assert.fail(`the aborted scan gave a score of ${report.score}`),
    (thrown: unknown) => thrown,
  );
  const elapsed = Date.now() - startedAt;
  assert.ok(elapsed < PROMPT_MS, `the aborted scan took ${elapsed}ms to reject`);
  return error;
}

function assertAborted(error: unknown): void {
  assert.ok(error instanceof AbortedError, String(error));
  assert.equal(error.code, 'ABORTED');
  assert.equal(error.name, 'AbortedError');
  assert.equal(error.message, 'the scan was aborted by its caller');
}

function abortSoon(controller: AbortController): void {
  setTimeout(() => {
    controller.abort();
  }, 20);
}

describe('aborted: the scan rejects with ABORTED', () => {
  it('before the first request, and sends none', async () => {
    const { fetch: routed, requests } = routedFetch(GOOD_ROUTES);
    const error = await abortedScan({ fetch: routed }, (controller) => {
      controller.abort();
      return {};
    });
    assertAborted(error);
    assert.deepEqual(requests, []);
  });

  it('during the DNS lookup', async () => {
    const error = await abortedScan({}, (controller) => ({
      resolveDns: async () => {
        abortSoon(controller);
        return new Promise<string[]>(() => undefined);
      },
    }));
    assertAborted(error);
  });

  it('during the connect', async () => {
    const error = await abortedScan({ fetch: neverConnects }, (controller) => {
      abortSoon(controller);
      return {};
    });
    assertAborted(error);
  });

  it('during the connect, when the transport hides the abort reason', async () => {
    const reasonless = (async (_url: string, init: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        untilAborted(init, () => {
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        });
      })) as unknown as typeof fetch;
    const error = await abortedScan({ fetch: reasonless }, (controller) => {
      abortSoon(controller);
      return {};
    });
    assertAborted(error);
  });

  it('during the body', async () => {
    const error = await abortedScan({}, (controller) => ({
      fetch: (async (url: string) => {
        const body = new ReadableStream<Uint8Array>({
          start(stream) {
            stream.enqueue(new TextEncoder().encode('<html><body>'));
            abortSoon(controller);
          },
        });
        const response = new Response(body, { headers: { 'content-type': 'text/html' } });
        Object.defineProperty(response, 'url', { value: url });
        return response;
      }) as unknown as typeof fetch,
    }));
    assertAborted(error);
  });

  it('between requests, after the homepage answered', async () => {
    const routed = routedFetch(GOOD_ROUTES);
    const error = await abortedScan({}, (controller) => ({
      fetch: (async (url: string, init: RequestInit) => {
        if (routed.requests.length === 1) controller.abort();
        return routed.fetch(url, init);
      }) as unknown as typeof fetch,
    }));
    assertAborted(error);
  });

  it('after the last request, when the scan has enough for a score', async () => {
    const error = await abortedScan({}, (controller) => ({
      probePage: async () => {
        controller.abort();
        return undefined;
      },
    }));
    assertAborted(error);
  });

  it('during the wait before the retry of an HTTP 429', async () => {
    let sent = 0;
    const error = await abortedScan({}, (controller) => ({
      fetch: (async (url: string) => {
        sent += 1;
        abortSoon(controller);
        return stubResponse({ status: 429, headers: { 'retry-after': '4' } }, url);
      }) as unknown as typeof fetch,
    }));
    assertAborted(error);
    assert.equal(sent, 1, 'the scan sends no retry after the abort');
  });

  it('for an origin scan and for a page scan', async () => {
    const options = { fetch: routedFetch(GOOD_ROUTES).fetch, resolveDns: stubResolver({}) };
    const aborted = AbortSignal.abort();
    await assert.rejects(scanOrigin(SITE, { ...options, signal: aborted }), AbortedError);

    const origin = await scanOrigin(SITE, options);
    await assert.rejects(
      scanPage(`${SITE}/about`, origin, { ...options, signal: aborted }),
      AbortedError,
    );
  });
});

describe('aborted: a scan that nobody aborts keeps its own failure', () => {
  it('reports a request timeout as an unreachable site, with a signal that stays open', async () => {
    const error = await checkReadiness(SITE, {
      fetch: neverConnects,
      resolveDns: stubResolver({}),
      signal: new AbortController().signal,
      timeoutMs: 100,
      deadlineMs: 5_000,
    }).catch((thrown: unknown) => thrown);
    assert.ok(!(error instanceof AbortedError), String(error));
    assert.equal((error as { code?: string }).code, 'TARGET_UNREACHABLE');
    assert.equal((error as { details: Record<string, unknown> }).details['kind'], 'timeout');
  });
});
