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
import { after, before, describe, it } from 'node:test';
import { gzipSync } from 'node:zlib';

import { createPinnedFetch } from '../../src/net/pinned-fetch.js';
import type { PinnedFetch } from '../../src/net/pinned-fetch.js';
import { UrlPolicy } from '../../src/net/url-policy.js';

const BODY = `<html><body><p>${'Real copy that was gzipped on the wire. '.repeat(40)}</p></body></html>`;

let server: Server;
let origin = '';
let pinned: PinnedFetch;

before(async () => {
  server = createServer((request, response) => {
    switch (request.url) {
      case '/gzip': {
        response.writeHead(200, { 'content-type': 'text/html', 'content-encoding': 'gzip' });
        response.end(gzipSync(BODY));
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
  pinned = createPinnedFetch({ policy: new UrlPolicy({ allowPrivateAddresses: true }) });
});

after(async () => {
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
    const strict = createPinnedFetch({ policy: new UrlPolicy({}) });
    try {
      await assert.rejects(() => strict.fetch(`${origin}/`, {}), /non-public|loopback|refus/i);
    } finally {
      await strict.close();
    }
  });
});
