/**
 * Finding the OpenAPI document: the homepage's RFC 8288 `Link` header and the
 * common paths beyond the two well-known ones.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import { checkReadiness } from '../../src/readiness/index.js';
import { stubResolver } from '../support/net.js';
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

function homeWithLink(link: string): Routes[string] {
  return { headers: { 'content-type': 'text/html', link }, chunks: [RICH_HOME] };
}

describe('OpenAPI discovery: the homepage Link header', () => {
  it('finds a document named by rel="service-desc" at a path no other probe tries', async () => {
    const report = await scanRoutes('https://api.example', {
      '/': homeWithLink('</docs/v3/spec.json>; rel="service-desc"; type="application/json"'),
      '/docs/v3/spec.json': { chunks: [OPENAPI_GOOD] },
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
      '/': homeWithLink('<http://169.254.169.254/openapi.json>; rel="service-desc"'),
      '/openapi.json': { chunks: [OPENAPI_GOOD] },
    });
    const report = await checkReadiness('https://api.example', {
      fetch,
      resolveDns: stubResolver({}),
    });
    assert.ok(requests.every((request) => !request.url.includes('169.254.169.254')));
    // The well-known path still answers, so the scan still finds a document.
    assert.equal(checksById(report)['openapi-spec']?.status, 'pass');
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

  it('ignores links whose relation is neither service-desc nor describedby', async () => {
    const { fetch, requests } = routedFetch({
      '/': homeWithLink('</specs/hidden.json>; rel="alternate"'),
      '/specs/hidden.json': { chunks: [OPENAPI_GOOD] },
    });
    await checkReadiness('https://api.example', { fetch, resolveDns: stubResolver({}) });
    assert.ok(requests.every((request) => !request.url.endsWith('/specs/hidden.json')));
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
    assert.equal(checksById(report)['openapi-spec']?.status, 'partial');
  });
});
