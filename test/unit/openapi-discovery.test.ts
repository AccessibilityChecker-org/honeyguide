/**
 * Finding the OpenAPI document: the homepage's RFC 8288 `Link` header and the
 * common paths beyond the two well-known ones.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import { checkReadiness } from '../../src/readiness/index.js';
import type { StubResponseSpec } from '../support/net.js';
import { stubFetch, stubResolver } from '../support/net.js';
import { OPENAPI_GOOD, RICH_HOME } from '../support/fixtures.js';
import type { Routes } from '../support/readiness.js';
import { checksById, routedFetch, scanRoutes } from '../support/readiness.js';

const SWAGGER_2 = JSON.stringify({
  swagger: '2.0',
  info: { title: 'Legacy API', version: '1.0.0' },
  paths: {
    '/items': {
      get: {
        operationId: 'listItems',
        description: 'List every item in the store.',
        responses: { 200: { description: 'The items' } },
      },
    },
  },
});

const YAML_SPEC = [
  'openapi: 3.0.3',
  'info:',
  '  title: YAML API',
  '  version: 1.0.0',
  'paths:',
  '  /items:',
  '    get:',
  '      operationId: listItems',
  '      description: List every item in the store.',
  '      responses:',
  "        '200':",
  '          description: The items',
  '',
].join('\n');

/** Larger than the 512 KiB cap of a well-known JSON document, with the version key last. */
const LARGE_SPEC = JSON.stringify({
  info: { title: 'Large API', version: '1.0.0', description: 'x'.repeat(600 * 1024) },
  paths: {
    '/items': {
      get: {
        operationId: 'listItems',
        description: 'List every item in the store.',
        responses: { 200: { description: 'The items' } },
      },
    },
  },
  swagger: '2.0',
});

function homeWithLink(link: string): StubResponseSpec {
  return { headers: { 'content-type': 'text/html', link }, chunks: [RICH_HOME] };
}

describe('OpenAPI discovery: the homepage Link header', () => {
  it('finds a document named by rel="service-desc" and reads it before a fixed path', async () => {
    const report = await scanRoutes('https://api.example', {
      '/': homeWithLink('</docs/v3/spec.json>; rel="service-desc"; type="application/json"'),
      '/docs/v3/spec.json': { chunks: [OPENAPI_GOOD] },
      '/openapi.json': { chunks: [SWAGGER_2] },
    });
    const checks = checksById(report);
    assert.equal(checks['openapi-spec']?.status, 'pass', checks['openapi-spec']?.evidence);
    assert.match(checks['openapi-spec']?.evidence ?? '', /2 operations/);
    assert.notEqual(checks['openapi-quality']?.status, 'na');
  });

  it('reads one header with several links, quoted parameters and several rel values', async () => {
    const link = [
      '<https://api.example/page/2>; rel="next"',
      '</specs/main.json>; title="Spec; v2, current"; rel="alternate describedby"',
    ].join(', ');
    const report = await scanRoutes('https://api.example', {
      '/': homeWithLink(link),
      '/specs/main.json': { chunks: [SWAGGER_2] },
    });
    const checks = checksById(report);
    assert.equal(checks['openapi-spec']?.status, 'pass', checks['openapi-spec']?.evidence);
    assert.match(checks['openapi-spec']?.evidence ?? '', /1 operations/);
  });

  it('requests a target on another public origin through the URL policy and counts it', async () => {
    const { fetch, requests } = routedFetch({
      '/': homeWithLink('<https://docs.other.example/openapi/v1.json>; rel=service-desc'),
      '/openapi/v1.json': { chunks: [OPENAPI_GOOD] },
    });
    const report = await checkReadiness('https://api.example', {
      fetch,
      resolveDns: stubResolver({}),
    });
    assert.ok(
      requests.some((request) => request.url === 'https://docs.other.example/openapi/v1.json'),
    );
    assert.equal(checksById(report)['openapi-spec']?.status, 'pass');
  });

  it('never sends a Link target at a private address', async () => {
    const { fetch, requests } = routedFetch({
      '/': homeWithLink(
        '<http://169.254.169.254/openapi.json>; rel="service-desc", </specs/main.json>; rel="service-desc"',
      ),
      '/specs/main.json': { chunks: [SWAGGER_2] },
    });
    const report = await checkReadiness('https://api.example', {
      fetch,
      resolveDns: stubResolver({}),
    });
    assert.ok(requests.every((request) => !request.url.includes('169.254.169.254')));
    // The next declared target still answers, so the scan still finds a document.
    assert.match(checksById(report)['openapi-spec']?.evidence ?? '', /1 operations/);
  });

  it('marks openapi-spec unmeasured when the URL policy refuses the only declared target', async () => {
    const report = await scanRoutes(
      'https://api.example',
      { '/': homeWithLink('<https://docs.other.example/spec.json>; rel="service-desc"') },
      { allowedHosts: ['api.example'] },
    );
    const check = checksById(report)['openapi-spec'];
    assert.equal(check?.status, 'na');
    assert.equal(check?.unmeasured, true);
  });

  it('requests only the links whose relation is service-desc or describedby', async () => {
    const { fetch, requests } = routedFetch({
      '/': homeWithLink(
        '</specs/hidden.json>; rel="alternate", <http://api.example/specs/main.json>; rel="describedby"',
      ),
      '/specs/hidden.json': { chunks: [OPENAPI_GOOD] },
      '/specs/main.json': { chunks: [SWAGGER_2] },
    });
    const report = await checkReadiness('https://api.example', {
      fetch,
      resolveDns: stubResolver({}),
    });
    assert.ok(requests.every((request) => !request.url.endsWith('/specs/hidden.json')));
    assert.ok(requests.some((request) => request.url === 'http://api.example/specs/main.json'));
    assert.match(checksById(report)['openapi-spec']?.evidence ?? '', /1 operations/);
  });

  it('grades a Link target that is private, missing or not an http(s) URL as a measured absence', async () => {
    const routes = (link: string | null): Routes => ({
      '/': {
        headers: { 'content-type': 'text/html', ...(link === null ? {} : { link }) },
        chunks: [`${RICH_HOME}<a href="/api/docs">API</a> our REST API docs`],
      },
    });
    const ids = ['openapi-spec', 'oauth-discovery', 'scoped-permissions'];
    const without = checksById(await scanRoutes('https://api.example', routes(null)));
    for (const id of ids) assert.equal(without[id]?.status, 'fail', `${id} without the header`);
    const links = [
      '<http://127.0.0.1/x.json>; rel="service-desc"',
      '<http://localhost/x.json>; rel="service-desc"',
      '</missing.json>; rel="service-desc"',
      '<mailto:api@api.example>; rel="service-desc", <http://[>; rel="service-desc"',
    ];
    for (const link of links) {
      const withLink = checksById(await scanRoutes('https://api.example', routes(link)));
      for (const id of ids) {
        assert.equal(withLink[id]?.status, 'fail', `${id} with ${link}`);
        assert.notEqual(withLink[id]?.unmeasured, true, `${id} with ${link}`);
      }
      assert.match(withLink['openapi-spec']?.evidence ?? '', /Link header/);
    }
  });

  it('grades a Link target on a host name with no address as a measured absence', async () => {
    const { fetch } = routedFetch({
      '/': {
        headers: {
          'content-type': 'text/html',
          link: '<https://gone.example/spec.json>; rel="service-desc"',
        },
        chunks: [`${RICH_HOME}<a href="/api/docs">API</a> our REST API docs`],
      },
    });
    const report = await checkReadiness('https://api.example', {
      fetch,
      resolveDns: stubResolver({ 'gone.example': [] }),
    });
    const check = checksById(report)['openapi-spec'];
    assert.equal(check?.status, 'fail', check?.evidence);
    assert.notEqual(check?.unmeasured, true);
  });

  it('requests at most three Link targets however many the header names', async () => {
    const link = Array.from({ length: 50 }, (_, index) => `</s${index}>; rel="service-desc"`).join(
      ', ',
    );
    const { fetch, requests } = routedFetch({ '/': homeWithLink(link) });
    await checkReadiness('https://api.example', { fetch, resolveDns: stubResolver({}) });
    const linked = requests.filter((request) => /\/s\d+$/.test(request.url));
    assert.deepEqual(
      linked.map((request) => request.url),
      ['https://api.example/s0', 'https://api.example/s1', 'https://api.example/s2'],
    );
  });

  it('does not request a fixed OpenAPI path twice when the header names it', async () => {
    const { fetch, requests } = routedFetch({
      '/': homeWithLink(
        '</openapi.json>; rel="service-desc", </swagger.json#x>; rel="describedby", ' +
          '</s0>; rel="service-desc", </s1>; rel="service-desc", </s2>; rel="service-desc"',
      ),
      '/s0': { chunks: [OPENAPI_GOOD] },
    });
    const report = await checkReadiness('https://api.example', {
      fetch,
      resolveDns: stubResolver({}),
    });
    const count = (path: string): number =>
      requests.filter((request) => new URL(request.url).pathname === path).length;
    assert.equal(count('/openapi.json'), 1);
    assert.equal(count('/swagger.json'), 1);
    // The skipped paths leave their slots to the targets after them.
    assert.equal(count('/s2'), 1);
    assert.equal(checksById(report)['openapi-spec']?.status, 'pass');
  });

  it('does not request /openapi.yaml twice when the header names it', async () => {
    const { fetch, requests } = routedFetch({
      '/': homeWithLink('</openapi.yaml>; rel="service-desc"'),
      '/openapi.yaml': { chunks: [YAML_SPEC] },
    });
    const report = await checkReadiness('https://api.example', {
      fetch,
      resolveDns: stubResolver({}),
    });
    const yaml = requests.filter((request) => new URL(request.url).pathname === '/openapi.yaml');
    assert.equal(yaml.length, 1);
    assert.match(checksById(report)['openapi-spec']?.evidence ?? '', /1 operations/);
  });

  it('reads a YAML document that the header names', async () => {
    const report = await scanRoutes('https://api.example', {
      '/': homeWithLink('</specs/main.yaml>; rel="service-desc"'),
      '/specs/main.yaml': { chunks: [YAML_SPEC] },
    });
    const checks = checksById(report);
    assert.equal(checks['openapi-spec']?.status, 'pass', checks['openapi-spec']?.evidence);
    assert.match(checks['openapi-spec']?.evidence ?? '', /1 operations/);
  });

  it('reads a Link target above the cap of a well-known JSON document', async () => {
    const report = await scanRoutes('https://api.example', {
      '/': homeWithLink('</specs/large.json>; rel="service-desc"'),
      '/specs/large.json': { chunks: [LARGE_SPEC] },
    });
    const checks = checksById(report);
    assert.equal(checks['openapi-spec']?.status, 'pass', checks['openapi-spec']?.evidence);
    assert.match(checks['openapi-spec']?.evidence ?? '', /1 operations/);
  });

  it('marks openapi-quality unmeasured when the byte cap cuts a Link target', async () => {
    const report = await scanRoutes(
      'https://api.example',
      {
        '/': homeWithLink('</specs/large.json>; rel="service-desc"'),
        '/specs/large.json': {
          headers: { 'content-type': 'application/json' },
          chunks: [LARGE_SPEC],
        },
      },
      { maxResponseBytes: 64 * 1024 },
    );
    const checks = checksById(report);
    assert.equal(checks['openapi-spec']?.status, 'pass', checks['openapi-spec']?.evidence);
    assert.match(checks['openapi-spec']?.evidence ?? '', /read only the first 65536 bytes/);
    assert.equal(checks['openapi-quality']?.unmeasured, true);
    assert.match(
      checks['openapi-quality']?.evidence ?? '',
      /large\.json is larger than 65536 bytes/,
    );
  });

  it('does not request a fixed OpenAPI path twice after the homepage redirects', async () => {
    const stub = stubFetch((url) => {
      const { hostname, pathname } = new URL(url);
      if (pathname !== '/') return undefined;
      if (hostname === 'api.example') {
        return { status: 301, headers: { location: 'https://www.api.example/' } };
      }
      return homeWithLink('</openapi.json>; rel="service-desc"');
    });
    await checkReadiness('https://api.example', {
      fetch: stub.fetch as unknown as typeof fetch,
      resolveDns: stubResolver({}),
    });
    const openapi = stub.requests.filter(
      (request) => new URL(request.url).pathname === '/openapi.json',
    );
    assert.deepEqual(
      openapi.map((request) => request.url),
      ['https://www.api.example/openapi.json'],
    );
  });
});

describe('OpenAPI discovery: common paths', () => {
  it('finds a Swagger document at /swagger.json', async () => {
    const report = await scanRoutes('https://api.example', {
      '/': { headers: { 'content-type': 'text/html' }, chunks: [RICH_HOME] },
      '/swagger.json': { chunks: [SWAGGER_2] },
    });
    const checks = checksById(report);
    assert.equal(checks['openapi-spec']?.status, 'pass', checks['openapi-spec']?.evidence);
    assert.match(checks['openapi-spec']?.evidence ?? '', /1 operations/);
  });

  it('reads a document at /swagger.json above the cap of a well-known JSON document', async () => {
    const report = await scanRoutes('https://api.example', {
      '/': { headers: { 'content-type': 'text/html' }, chunks: [RICH_HOME] },
      '/swagger.json': { chunks: [LARGE_SPEC] },
    });
    const checks = checksById(report);
    assert.equal(checks['openapi-spec']?.status, 'pass', checks['openapi-spec']?.evidence);
    assert.match(checks['openapi-spec']?.evidence ?? '', /1 operations/);
  });

  it('finds an OpenAPI document at /api-docs', async () => {
    const report = await scanRoutes('https://api.example', {
      '/': { headers: { 'content-type': 'text/html' }, chunks: [RICH_HOME] },
      '/api-docs': { chunks: [OPENAPI_GOOD] },
    });
    assert.equal(checksById(report)['openapi-spec']?.status, 'pass');
  });

  it('reports an unparseable document at /swagger.json as partial', async () => {
    const report = await scanRoutes('https://api.example', {
      '/': { headers: { 'content-type': 'text/html' }, chunks: [RICH_HOME] },
      '/swagger.json': { chunks: ['{"swagger": "2.0", "paths": {'] },
    });
    const checks = checksById(report);
    assert.equal(checks['openapi-spec']?.status, 'partial');
    // The document is unreadable, but it still shows that the site has an API.
    assert.equal(checks['oauth-discovery']?.status, 'fail');
  });
});
