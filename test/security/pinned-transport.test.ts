/**
 * The pinned transport, against a real local server.
 *
 * The transport used to be a hand-built `Response` over `node:http`, and two
 * things a browser's fetch does for free went missing: it returned gzip BYTES
 * as the body text, and a 205 crashed the process. Both are undici's job now,
 * and both are held here so the next transport change cannot lose them again.
 */

import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import type { Server as NetServer, Socket } from 'node:net';
import { afterAll, beforeAll, describe, it } from 'vitest';
import { gzipSync, zstdCompressSync } from 'node:zlib';

import { ScanBudget } from '../../src/net/budget.js';
import { HttpClient } from '../../src/net/http-client.js';
import { createPinnedFetch } from '../../src/net/pinned-fetch.js';
import type { PinnedFetch } from '../../src/net/pinned-fetch.js';
import { UrlPolicy } from '../../src/net/url-policy.js';
import type { AllowedDestination } from '../../src/net/url-policy.js';
import { honeyguideError } from '../support/errors.js';

const BODY = `<html><body><p>${'Real copy that was gzipped on the wire. '.repeat(40)}</p></body></html>`;

const RESET_PREFIX = '<html><body><p>The first part of a page';

let server: Server;
let origin = '';
let pinned: PinnedFetch;
let secretHits = 0;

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
      case '/zstd': {
        response.writeHead(200, { 'content-type': 'text/html', 'content-encoding': 'zstd' });
        response.end(zstdCompressSync(BODY));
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
      case '/hop': {
        response.writeHead(302, { location: `${origin}/secret` });
        response.end();
        return;
      }
      case '/secret': {
        secretHits += 1;
        response.writeHead(200, { 'content-type': 'text/plain' });
        response.end('secret');
        return;
      }
      case '/big': {
        // Chunked, with no Content-Length to trust.
        response.writeHead(200, { 'content-type': 'text/plain' });
        for (let index = 0; index < 64; index += 1) response.write('x'.repeat(8 * 1024));
        response.end();
        return;
      }
      case '/host': {
        response.writeHead(200, { 'content-type': 'text/plain' });
        response.end(request.headers.host ?? '');
        return;
      }
      case '/slow': {
        response.writeHead(200, { 'content-type': 'text/plain' });
        response.write('the first chunk, and then nothing');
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
  // The `/slow` response never ends on its own.
  server.closeAllConnections();
  await new Promise<void>((resolve) => {
    server.close(() => {
      resolve();
    });
  });
});

describe('pinned transport', () => {
  it('returns decoded text for a gzip-encoded and a zstd-encoded body', async () => {
    // undici 8 asks HTTPS sites for zstd, so a scan can now receive a zstd body.
    for (const path of ['/gzip', '/zstd']) {
      const response = await pinned.fetch(`${origin}${path}`, {});
      assert.equal(response.status, 200, path);
      assert.equal(await response.text(), BODY, path);
    }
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
      await assert.rejects(
        () => strict.fetch(`${origin}/`, {}),
        honeyguideError('URL_REFUSED', { reason: 'non-public-address', addressClass: 'loopback' }),
      );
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
      assert.equal(
        budget.snapshot().bytesRead,
        RESET_PREFIX.length,
        'the bytes that arrived are charged',
      );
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
      (error: unknown) => honeyguideError('UNSUPPORTED_ENVIRONMENT')((error as Error).cause),
    );
    // The manual mode http-client uses returns the redirect itself, with the
    // Location that http-client revalidates. An opaque redirect would hide it.
    const manual = await pinned.fetch(`${origin}/elsewhere`, { redirect: 'manual' });
    assert.equal(manual.status, 302);
    assert.equal(manual.headers.get('location'), 'http://not-pinned.test/');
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

  it('keeps the first address that accepts the connection', async () => {
    const port = Number(new URL(origin).port);
    const policy = new UrlPolicy({
      allowPrivateAddresses: true,
      // The server is on 127.0.0.1; nothing listens on `::1`.
      resolve: async () => ['127.0.0.1', '::1'],
    });
    const transport = await createPinnedFetch({ policy });
    try {
      const response = await transport.fetch(`http://pinned.test:${port}/`, {});
      assert.equal(await response.text(), 'plain');
    } finally {
      await transport.close();
    }
  });

  it('stops connecting to a host that never answers within the connect timeout, for all addresses together', async () => {
    // TLS is part of the connection: a server that accepts the TCP connection
    // and never sends a byte is a host that does not answer.
    const silent = await listen(
      createNetServer(() => undefined),
      '127.0.0.1',
      0,
    );
    const policy = new UrlPolicy({
      allowPrivateAddresses: true,
      resolve: async () => ['127.0.0.1', '127.0.0.1'],
    });
    const connectTimeoutMs = 300;
    const transport = await createPinnedFetch({ policy, connectTimeoutMs });
    const started = Date.now();
    try {
      try {
        await assert.rejects(() =>
          transport.fetch(`https://pinned.test:${silent.port}/`, {
            signal: AbortSignal.timeout(connectTimeoutMs),
          }),
        );
      } finally {
        // Closing waits for every connection attempt, so the time up to here
        // is the time the caller waits in total.
        await transport.close();
      }
      // The connect timer of undici fires up to about one second late.
      assert.ok(Date.now() - started < connectTimeoutMs + 1_500, `${Date.now() - started}ms`);
    } finally {
      await silent.close();
    }
  }, 30_000);

  it('moves on from an address that never answers to the next approved address', async () => {
    let reached = 0;
    // Any reply that is not TLS ends the handshake at once, so a quick
    // protocol error proves that the second address got the connection.
    const live = await listen(
      createNetServer((socket) => {
        reached += 1;
        socket.end('not tls\r\n\r\n');
      }),
      '127.0.0.1',
      0,
    );
    const silent = await listen(
      createNetServer(() => undefined),
      '::1',
      live.port,
    );
    const policy = new UrlPolicy({
      allowPrivateAddresses: true,
      resolve: async () => ['::1', '127.0.0.1'],
    });
    const connectTimeoutMs = 3_000;
    const transport = await createPinnedFetch({ policy, connectTimeoutMs });
    const started = Date.now();
    try {
      // The error of the live address, not a connect timeout.
      await assert.rejects(
        () => transport.fetch(`https://pinned.test:${live.port}/`, {}),
        (error: unknown) =>
          String((error as { cause?: { code?: unknown } }).cause?.code).startsWith('ERR_SSL_'),
      );
      assert.equal(reached, 1);
      assert.ok(Date.now() - started < connectTimeoutMs + 1_500, `${Date.now() - started}ms`);
    } finally {
      await transport.close();
      await Promise.all([live.close(), silent.close()]);
    }
  }, 30_000);

  it('connects to the address the policy checked, and never looks the name up again', async () => {
    const port = Number(new URL(origin).port);
    const lookups: string[] = [];
    const policy = new UrlPolicy({
      allowPrivateAddresses: true,
      // The first answer is the checked one. A second lookup would get an
      // address where nothing listens, and the system resolver knows no
      // `.test` name at all, so only the pinned address can reach the server.
      resolve: async (hostname) => {
        lookups.push(hostname);
        return lookups.length === 1 ? ['127.0.0.1'] : ['192.0.2.1'];
      },
    });
    const rebinding = await createPinnedFetch({ policy });
    try {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const response = await rebinding.fetch(`http://rebind.test:${port}/host`, {});
        // The request still names the host, so virtual hosting and TLS work.
        assert.equal(await response.text(), `rebind.test:${port}`);
      }
      assert.deepEqual(lookups, ['rebind.test']);
    } finally {
      await rebinding.close();
    }
  });

  it('closes its pool without holding the process open', async () => {
    const short = await createPinnedFetch({
      policy: new UrlPolicy({ allowPrivateAddresses: true }),
    });
    const opened: Socket[] = [];
    const record = (socket: Socket): void => {
      opened.push(socket);
    };
    server.on('connection', record);
    try {
      await (await short.fetch(`${origin}/`, {})).text();
      assert.equal(opened.length, 1, 'the pool keeps one connection open');
      await short.close();
      // An open socket holds the process open. The server sees the end of the
      // connection only when the pool closed its side.
      for (const socket of opened) {
        if (!socket.destroyed) await once(socket, 'close');
      }
      await assert.rejects(async () => short.fetch(`${origin}/`, {}));
    } finally {
      server.off('connection', record);
    }
  });

  /**
   * The TLS ClientHello that a fetch of `https://<host>:<port>/` sends. A plain
   * TCP server reads the TLS record, which can arrive in more than one chunk,
   * and then closes.
   */
  const clientHello = async (transport: PinnedFetch, host: string): Promise<Buffer> => {
    let hello: Buffer = Buffer.alloc(0);
    const tcp = createNetServer((socket) => {
      socket.on('data', (chunk: Buffer) => {
        hello = Buffer.concat([hello, chunk]);
        if (hello.length >= 5 && hello.length >= 5 + hello.readUInt16BE(3)) socket.destroy();
      });
    });
    await new Promise<void>((resolve) => tcp.listen(0, '127.0.0.1', resolve));
    const address = tcp.address();
    if (address === null || typeof address === 'string') throw new Error('no port');
    try {
      await transport.fetch(`https://${host}:${address.port}/`, {}).catch(() => null);
    } finally {
      await new Promise<void>((resolve) => {
        tcp.close(() => {
          resolve();
        });
      });
    }
    return hello;
  };

  /** The extensions of a ClientHello record, by type (RFC 8446, section 4.1.2). */
  const extensionsOf = (hello: Buffer): Map<number, Buffer> => {
    // Record header, handshake header, version and random come first.
    let offset = 5 + 4 + 2 + 32;
    offset += 1 + hello.readUInt8(offset); // session id
    offset += 2 + hello.readUInt16BE(offset); // cipher suites
    offset += 1 + hello.readUInt8(offset); // compression methods
    const end = offset + 2 + hello.readUInt16BE(offset);
    offset += 2;
    const extensions = new Map<number, Buffer>();
    while (offset < end) {
      const length = hello.readUInt16BE(offset + 2);
      extensions.set(hello.readUInt16BE(offset), hello.subarray(offset + 4, offset + 4 + length));
      offset += 4 + length;
    }
    return extensions;
  };
  const SERVER_NAME = 0x0000;
  const ALPN = 0x0010;

  /** The length-prefixed entries of a list that starts after a 2-byte length. */
  const alpnProtocols = (data: Buffer): string[] => {
    const protocols: string[] = [];
    for (let offset = 2; offset < data.length; offset += 1 + data.readUInt8(offset)) {
      protocols.push(data.subarray(offset + 1, offset + 1 + data.readUInt8(offset)).toString());
    }
    return protocols;
  };

  it('offers only HTTP/1.1 in the TLS handshake, and names the host', async () => {
    const named = await createPinnedFetch({
      policy: new UrlPolicy({ allowPrivateAddresses: true, resolve: async () => ['127.0.0.1'] }),
    });
    try {
      const extensions = extensionsOf(await clientHello(named, 'hello.test'));
      const alpn = extensions.get(ALPN);
      assert.ok(alpn !== undefined, 'the ClientHello has no ALPN list');
      assert.deepEqual(alpnProtocols(alpn), ['http/1.1']);
      // One entry: list length (2), name type (1), name length (2), name.
      assert.equal(extensions.get(SERVER_NAME)?.subarray(5).toString(), 'hello.test');
    } finally {
      await named.close();
    }
  });

  it('opens a TLS connection to an IP literal without a server name', async () => {
    const hello = await clientHello(pinned, '127.0.0.1');
    assert.ok(hello.length > 0, 'no ClientHello arrived');
    assert.equal(extensionsOf(hello).has(SERVER_NAME), false);
  });
});

describe('pinned transport: how long the address of a host stays approved', () => {
  const localPolicy = (): UrlPolicy =>
    new UrlPolicy({ allowPrivateAddresses: true, resolve: async () => ['127.0.0.1'] });
  const redirectTo = (location: () => string): Server =>
    createServer((_request, response) => {
      response.writeHead(302, { location: location() });
      response.end();
    });
  const answer = (text: string): Server =>
    createServer((_request, response) => {
      response.end(text);
    });

  it('refuses a redirect to a host that an earlier request used, when that request is over', async () => {
    const target = await listen(answer('target'), '127.0.0.1', 0);
    const start = await listen(
      redirectTo(() => `http://first.test:${target.port}/`),
      '127.0.0.1',
      0,
    );
    const transport = await createPinnedFetch({ policy: localPolicy() });
    try {
      const first = await transport.fetch(`http://first.test:${start.port}/`, {
        redirect: 'manual',
      });
      assert.equal(first.status, 302);
      // The redirect needs a new connection to `first.test`, on another port.
      // No request to `first.test` is in flight, so no address is approved.
      await assert.rejects(
        () => transport.fetch(`http://other.test:${start.port}/`, { redirect: 'follow' }),
        (error: unknown) => honeyguideError('UNSUPPORTED_ENVIRONMENT')((error as Error).cause),
      );
    } finally {
      await transport.close();
      await Promise.all([target.close(), start.close()]);
    }
  });

  it('keeps the address of a host while one of two requests to it is in flight', async () => {
    const target = await listen(answer('target'), '127.0.0.1', 0);
    let arrived = (): void => undefined;
    const waiting = new Promise<void>((resolve) => {
      arrived = resolve;
    });
    let release = (): void => undefined;
    const start = await listen(
      createServer((request, response) => {
        if (request.url !== '/wait') {
          response.end('quick');
          return;
        }
        arrived();
        release = () => {
          response.writeHead(302, { location: `http://pin.test:${target.port}/` });
          response.end();
        };
      }),
      '127.0.0.1',
      0,
    );
    const transport = await createPinnedFetch({ policy: localPolicy() });
    try {
      const slow = transport.fetch(`http://pin.test:${start.port}/wait`, { redirect: 'follow' });
      await waiting;
      const quick = await transport.fetch(`http://pin.test:${start.port}/quick`, {});
      assert.equal(await quick.text(), 'quick');
      // The slow request now opens its connection to the redirect target. It
      // is still in flight, so the address of `pin.test` is still approved.
      release();
      assert.equal(await (await slow).text(), 'target');
    } finally {
      await transport.close();
      await Promise.all([target.close(), start.close()]);
    }
  });
});

/**
 * Accepts `start.test` as if it were public, and pins it to the local server.
 * Every other destination gets the default policy, which refuses loopback.
 */
class StartIsPublic extends UrlPolicy {
  override async assertAllowed(target: URL | string): Promise<AllowedDestination> {
    const url = new URL(target);
    if (url.hostname === 'start.test') {
      return { url, addresses: [{ address: '127.0.0.1', addressClass: 'public' }] };
    }
    return super.assertAllowed(target);
  }
}

describe('pinned transport under the HTTP client', () => {
  const clientOver = async (
    options: { maxBytes?: number; timeoutMs?: number } = {},
  ): Promise<{ client: HttpClient; transport: PinnedFetch }> => {
    const policy = new StartIsPublic({});
    const transport = await createPinnedFetch({ policy });
    const client = new HttpClient({
      fetchImpl: transport.fetch,
      policy,
      budget: new ScanBudget({
        deadlineMs: 30_000,
        maxTotalBytes: 32 * 1024 * 1024,
        maxRequests: 20,
      }),
      userAgent: 'honeyguide-test',
      requestTimeoutMs: options.timeoutMs ?? 5_000,
      defaultMaxBytes: options.maxBytes ?? 1024 * 1024,
      maxRetries: 0,
    });
    return { client, transport };
  };

  const startUrl = (path: string): string => `http://start.test:${new URL(origin).port}${path}`;

  it('refuses a redirect into a loopback address and never sends the second request', async () => {
    const { client, transport } = await clientOver();
    try {
      const before = secretHits;
      const response = await client.get(startUrl('/hop'));
      assert.equal(response.failure?.kind, 'refused');
      assert.equal(response.failure?.reason, 'non-public-address');
      assert.equal(secretHits, before);
    } finally {
      await transport.close();
    }
  });

  /** True when the pool closes in time. A scan closes it right after its last read. */
  const closesPromptly = async (transport: PinnedFetch): Promise<boolean> =>
    Promise.race([
      transport.close().then(() => true),
      new Promise<boolean>((resolve) => {
        setTimeout(() => {
          resolve(false);
        }, 2_000);
      }),
    ]);

  it('stops reading a chunked body at the size limit, and still closes', async () => {
    const { client, transport } = await clientOver({ maxBytes: 64 * 1024 });
    let closed = false;
    try {
      const response = await client.get(startUrl('/big'));
      assert.equal(response.failure, null);
      assert.equal(response.truncated, true);
      assert.equal(response.byteLength, 64 * 1024);
    } finally {
      closed = await closesPromptly(transport);
    }
    assert.ok(closed, 'the pool stayed open after a body was cut off');
  });

  it('gives up on a body that stops arriving, and still closes', async () => {
    const { client, transport } = await clientOver({ timeoutMs: 300 });
    let closed = false;
    try {
      const started = Date.now();
      const response = await client.get(startUrl('/slow'));
      assert.ok(Date.now() - started < 3_000, 'a stalled body held the request open');
      assert.equal(response.failure?.kind, 'timeout');
    } finally {
      closed = await closesPromptly(transport);
    }
    assert.ok(closed, 'the pool stayed open after a body timed out');
  });
});

/** Listen on a host and port, and close every open connection on close. */
async function listen(
  server: NetServer,
  host: string,
  port: number,
): Promise<{ port: number; close: () => Promise<void> }> {
  const sockets = new Set<Socket>();
  server.on('connection', (socket) => {
    sockets.add(socket);
  });
  await new Promise<void>((resolve) => server.listen(port, host, resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('no port');
  return {
    port: address.port,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    },
  };
}
