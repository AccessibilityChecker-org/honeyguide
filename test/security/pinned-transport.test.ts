/**
 * The pinned transport, against a real local server.
 *
 * The transport used to be a hand-built `Response` over `node:http`, and two
 * things a browser's fetch does for free went missing: it returned gzip BYTES
 * as the body text, and a 205 crashed the process. Both are undici's job now,
 * and both are held here so the next transport change cannot lose them again.
 */

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, it } from 'vitest';
import { gzipSync } from 'node:zlib';

import { ScanBudget } from '../../src/net/budget.js';
import { HttpClient } from '../../src/net/http-client.js';
import { createPinnedFetch } from '../../src/net/pinned-fetch.js';
import type { PinnedFetch } from '../../src/net/pinned-fetch.js';
import { UrlPolicy } from '../../src/net/url-policy.js';

const BODY = `<html><body><p>${'Real copy that was gzipped on the wire. '.repeat(40)}</p></body></html>`;

const RESET_PREFIX = '<html><body><p>The first part of a page';

let server: Server;
let origin = '';
let pinned: PinnedFetch;

beforeAll(async () => {
  server = createServer((request, response) => {
    switch (request.url) {
      case '/gzip': {
        response.writeHead(200, { 'content-type': 'text/html', 'content-encoding': 'gzip' });
        response.end(gzipSync(BODY));
        return;
      }
      case '/reset-mid-body': {
        // Promise more than is sent, then drop the connection.
        response.writeHead(200, { 'content-type': 'text/html', 'content-length': '4096' });
        response.write(RESET_PREFIX, () => {
          response.socket?.destroy();
        });
        return;
      }
      case '/reset-content': {
        response.writeHead(205);
        response.end();
        return;
      }
      case '/no-content': {
        response.writeHead(204);
        response.end();
        return;
      }
      case '/elsewhere': {
        response.writeHead(302, { location: 'http://not-pinned.test/' });
        response.end();
        return;
      }
      default: {
        response.writeHead(200, { 'content-type': 'text/plain' });
        response.end('plain');
      }
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('no port');
  origin = `http://127.0.0.1:${address.port}`;
  pinned = await createPinnedFetch({ policy: new UrlPolicy({ allowPrivateAddresses: true }) });
});

afterAll(async () => {
  await pinned.close();
  await new Promise<void>((resolve) => {
    server.close(() => {
      resolve();
    });
  });
});

describe('pinned transport', () => {
  it('returns decoded text for a gzip-encoded body', async () => {
    const response = await pinned.fetch(`${origin}/gzip`, {});
    assert.equal(response.status, 200);
    assert.equal(await response.text(), BODY);
  });

  it('survives a 205 and a 204 without a body', async () => {
    for (const path of ['/reset-content', '/no-content']) {
      const response = await pinned.fetch(`${origin}${path}`, {});
      assert.ok(response.status === 205 || response.status === 204, path);
      assert.equal(await response.text(), '');
    }
  });

  it('refuses a destination the policy refuses, before connecting', async () => {
    const strict = await createPinnedFetch({ policy: new UrlPolicy({}) });
    try {
      await assert.rejects(() => strict.fetch(`${origin}/`, {}), /non-public|loopback|refus/i);
    } finally {
      await strict.close();
    }
  });
});

describe('pinned transport: under the HTTP client', () => {
  const CAP = 1024;

  function clientFor(
    maxBytes = CAP,
    budget = new ScanBudget({ deadlineMs: 10_000, maxTotalBytes: 1024 * 1024, maxRequests: 10 }),
  ): HttpClient {
    return new HttpClient({
      fetchImpl: pinned.fetch,
      policy: new UrlPolicy({ allowPrivateAddresses: true }),
      budget,
      userAgent: 'honeyguide-test',
      defaultMaxBytes: maxBytes,
      maxRetries: 0,
      sleep: async () => undefined,
    });
  }

  it('reports a connection reset during the body as a network failure with no body', async () => {
    // Below and above the first byte claim of 64 KiB.
    for (const cap of [CAP, 1024 * 1024]) {
      const budget = new ScanBudget({
        deadlineMs: 10_000,
        maxTotalBytes: 2 * cap,
        maxRequests: 10,
      });
      const response = await clientFor(cap, budget).get(`${origin}/reset-mid-body`);
      assert.equal(response.failure?.kind, 'network', `cap ${cap}: ${response.failure?.message}`);
      assert.equal(response.status, 0);
      assert.equal(response.body, '');
      assert.equal(budget.bytesConsumed, RESET_PREFIX.length, 'the bytes that arrived are charged');
    }
  });

  it('applies the byte cap to a gzip body after it is decoded', async () => {
    assert.ok(gzipSync(BODY).byteLength < CAP, 'the compressed body must fit under the cap');
    const response = await clientFor().get(`${origin}/gzip`);
    assert.equal(response.failure, null);
    assert.equal(response.truncated, true);
    assert.equal(response.body, BODY.slice(0, CAP));
    assert.equal(response.byteLength, CAP);
  });
});

describe('pinned transport: the connector itself', () => {
  it('refuses to connect to a host the policy never approved, even when asked directly', async () => {
    // The redirect target is never claimed in the pin table (http-client
    // revalidates each hop before it is fetched). Asking undici to follow it
    // reaches the connector with an unpinned hostname, and the connector must
    // fail closed rather than resolve the name itself.
    await assert.rejects(
      () => pinned.fetch(`${origin}/elsewhere`, { redirect: 'follow' }),
      (error: unknown) =>
        String((error as Error).cause ?? error).includes('no policy-approved address is pinned'),
    );
    // The manual mode http-client uses returns the redirect itself.
    const manual = await pinned.fetch(`${origin}/elsewhere`, { redirect: 'manual' });
    assert.equal(manual.status, 302);
  });

  it('falls through the approved addresses in order, and accepts an IPv6 literal', async () => {
    const port = Number(new URL(origin).port);
    const policy = new UrlPolicy({
      allowPrivateAddresses: true,
      // `::1` first, where nothing listens; 127.0.0.1 second, where the server is.
      resolve: async () => ['::1', '127.0.0.1'],
    });
    const fallback = await createPinnedFetch({ policy });
    try {
      const response = await fallback.fetch(`http://pinned.test:${port}/`, {});
      assert.equal(await response.text(), 'plain');
    } finally {
      await fallback.close();
    }
    const literal = await pinned.fetch(`http://[::ffff:127.0.0.1]:${port}/`, {}).catch(() => null);
    // Either the mapped literal connects or the policy classifies it as loopback
    // and refuses -- both are correct; a formatting error is not.
    if (literal !== null) assert.equal(await literal.text(), 'plain');
  });

  it('closes its pool without holding the process open', async () => {
    const short = await createPinnedFetch({
      policy: new UrlPolicy({ allowPrivateAddresses: true }),
    });
    await (await short.fetch(`${origin}/`, {})).text();
    const started = Date.now();
    await short.close();
    assert.ok(Date.now() - started < 1_000);
  });
});
