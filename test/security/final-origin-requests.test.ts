/**
 * After a homepage redirect, the scan sends its other requests to the host
 * where the homepage landed. The scanned site controls that redirect, so each
 * of those requests must still pass the URL policy, the DNS check and the
 * pinned connection.
 */

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, it } from 'vitest';

import { UrlBlockedError } from '../../src/errors.js';
import { checkReadiness } from '../../src/readiness/index.js';
import { originRoutedFetch } from '../support/readiness.js';
import type { Routes } from '../support/readiness.js';

const APEX = 'https://s.example';
const WWW = 'https://www.s.example';
const PUBLIC = '93.184.216.34';

const HOME = {
  headers: { 'content-type': 'text/html' },
  chunks: ['<html lang="en"><head><title>Site</title></head><body><h1>Site</h1></body></html>'],
};
const APEX_ROUTES: Routes = { '/': { status: 301, headers: { location: `${WWW}/` } } };

describe('final origin: the DNS check covers the host where the homepage landed', () => {
  it('refuses a redirect to a host that resolves to a private address', async () => {
    for (const probe of [false, true]) {
      const routed = originRoutedFetch({ [APEX]: APEX_ROUTES, [WWW]: { '/': HOME } });
      await assert.rejects(
        checkReadiness(APEX, {
          fetch: routed.fetch,
          probe,
          resolveDns: async (hostname) => [hostname === 'www.s.example' ? '10.0.0.5' : PUBLIC],
        }),
        UrlBlockedError,
      );
      assert.deepEqual(routed.requests, [APEX]);
    }
  });

  it('resolves each host before the first request to it', async () => {
    const events: string[] = [];
    const routed = originRoutedFetch({ [APEX]: APEX_ROUTES, [WWW]: { '/': HOME } });
    const recording = (async (input: string, init: RequestInit) => {
      events.push(`request ${new URL(input).hostname}`);
      return routed.fetch(input, init);
    }) as unknown as typeof fetch;
    await checkReadiness(APEX, {
      fetch: recording,
      probe: true,
      uaProbes: false,
      resolveDns: async (hostname) => {
        events.push(`resolve ${hostname}`);
        return [PUBLIC];
      },
    });

    const hosts = new Set(routed.requests.map((url) => new URL(url).hostname));
    assert.deepEqual([...hosts].sort(), ['mcp.s.example', 's.example', 'www.s.example']);
    for (const host of hosts) {
      const resolved = events.indexOf(`resolve ${host}`);
      assert.ok(resolved !== -1, `${host} was not resolved`);
      assert.ok(resolved < events.indexOf(`request ${host}`), `${host} was requested first`);
    }
  });

  it('sends no request to a final host outside allowedHosts', async () => {
    const routed = originRoutedFetch({ [APEX]: APEX_ROUTES, [WWW]: { '/': HOME } });
    await assert.rejects(
      checkReadiness(APEX, {
        fetch: routed.fetch,
        probe: true,
        allowedHosts: ['s.example'],
        resolveDns: async () => [PUBLIC],
      }),
      UrlBlockedError,
    );
    assert.deepEqual(routed.requests, [APEX]);
  });
});

/**
 * `--probe` sends POST requests. The scanned site chooses the redirect, so a
 * redirect must not choose the host that receives them.
 */
describe('final origin: the active probes after a redirect to another site', () => {
  const other = 'https://other.example';
  const sites = {
    [APEX]: { '/': { status: 301, headers: { location: `${other}/` } } },
    [other]: { '/': HOME },
  };

  const postedHosts = async (options: {
    probeEndpointHosts?: readonly string[];
    probeAllowCrossOrigin?: boolean;
  }): Promise<{ hosts: string[]; warnings: readonly string[] }> => {
    const posted = new Set<string>();
    const routed = originRoutedFetch(sites);
    const recording = (async (input: string, init: RequestInit) => {
      if (init.method === 'POST') posted.add(new URL(input).hostname);
      return routed.fetch(input, init);
    }) as unknown as typeof fetch;
    const report = await checkReadiness(APEX, {
      fetch: recording,
      probe: true,
      uaProbes: false,
      resolveDns: async () => [PUBLIC],
      ...options,
    });
    return { hosts: [...posted].sort(), warnings: report.warnings };
  };

  it('sends no POST to the other site and says that the probe stayed', async () => {
    const { hosts, warnings } = await postedHosts({});
    assert.deepEqual(hosts, ['mcp.s.example', 's.example']);
    assert.ok(
      warnings.some((line) => line.includes('the MCP probe stayed on s.example')),
      warnings.join('\n'),
    );
  });

  it('probes the other site when the operator names its host', async () => {
    const { hosts, warnings } = await postedHosts({ probeEndpointHosts: ['Other.example '] });
    assert.deepEqual(hosts, ['mcp.other.example', 'other.example']);
    assert.ok(!warnings.some((line) => line.includes('the MCP probe stayed')), warnings.join('\n'));
  });

  it('probes the other site when the operator permits every cross-origin endpoint', async () => {
    const { hosts } = await postedHosts({ probeAllowCrossOrigin: true });
    assert.deepEqual(hosts, ['mcp.other.example', 'other.example']);
  });

  it('follows a redirect to www on the same site', async () => {
    const posted = new Set<string>();
    const routed = originRoutedFetch({ [APEX]: APEX_ROUTES, [WWW]: { '/': HOME } });
    const recording = (async (input: string, init: RequestInit) => {
      if (init.method === 'POST') posted.add(new URL(input).hostname);
      return routed.fetch(input, init);
    }) as unknown as typeof fetch;
    const report = await checkReadiness(APEX, {
      fetch: recording,
      probe: true,
      uaProbes: false,
      resolveDns: async () => [PUBLIC],
    });
    assert.deepEqual([...posted].sort(), ['mcp.s.example', 'www.s.example']);
    assert.ok(!report.warnings.some((line) => line.includes('the MCP probe stayed')));
  });

  it('treats another port on the same host as another site', async () => {
    const ported = 'https://s.example:8443';
    const posted = new Set<string>();
    const routed = originRoutedFetch({
      [APEX]: { '/': { status: 301, headers: { location: `${ported}/` } } },
      [ported]: { '/': HOME },
    });
    const recording = (async (input: string, init: RequestInit) => {
      if (init.method === 'POST') posted.add(new URL(input).host);
      return routed.fetch(input, init);
    }) as unknown as typeof fetch;
    await checkReadiness(APEX, {
      fetch: recording,
      probe: true,
      uaProbes: false,
      resolveDns: async () => [PUBLIC],
    });
    assert.ok(!posted.has('s.example:8443'), [...posted].join(', '));
  });
});

/**
 * Two local servers behind names that no real resolver knows. A request can
 * reach them only on the address that the policy approved for the name.
 */
describe('final origin: the pinned connection carries the requests', () => {
  let apex: Server;
  let www: Server;
  let apexUrl = '';
  const wwwRequests: { host: string | undefined; path: string | undefined }[] = [];

  const listen = async (server: Server): Promise<number> => {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('no port');
    return address.port;
  };

  beforeAll(async () => {
    www = createServer((request, response) => {
      wwwRequests.push({ host: request.headers.host, path: request.url });
      if (request.url === '/') {
        response.writeHead(200, { 'content-type': 'text/html' });
        response.end(HOME.chunks[0]);
        return;
      }
      response.writeHead(404, { 'content-type': 'text/plain' });
      response.end('not found');
    });
    const wwwPort = await listen(www);
    apex = createServer((_request, response) => {
      response.writeHead(301, { location: `http://www.apex.test:${wwwPort}/` });
      response.end();
    });
    apexUrl = `http://apex.test:${await listen(apex)}`;
  });

  afterAll(async () => {
    for (const server of [apex, www]) {
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    }
  });

  it('reaches the final host on the address that the policy approved', async () => {
    const resolved: string[] = [];
    const report = await checkReadiness(apexUrl, {
      allowPrivateAddresses: true,
      uaProbes: false,
      resolveDns: async (hostname) => {
        resolved.push(hostname);
        return ['127.0.0.1'];
      },
    });

    assert.equal(new URL(report.finalUrl).hostname, 'www.apex.test');
    assert.ok(resolved.includes('www.apex.test'), resolved.join(', '));
    const paths = wwwRequests.map((request) => request.path);
    for (const path of ['/robots.txt', '/llms.txt', '/.well-known/mcp.json', '/about']) {
      assert.ok(paths.includes(path), `${path} did not reach the final host: ${paths.join(', ')}`);
    }
    assert.deepEqual(
      [...new Set(wwwRequests.map((request) => new URL(`http://${request.host}`).hostname))],
      ['www.apex.test'],
    );
  });
});
