/**
 * Input that is present but wrong, at each boundary that a check reads: a header with the right
 * name and a value without meaning, a JSON field of the wrong type, a date that does not parse, a
 * `$ref` to nothing. Presence alone must not get credit.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import { namesFieldPurpose } from '../../src/rules/input-missing-autocomplete.js';
import { hasApiSurface } from '../../src/readiness/analysis/api-surface.js';
import { looksLikeCommerce } from '../../src/readiness/analysis/commerce.js';
import { hasPlausibleDateDeep } from '../../src/readiness/analysis/json-ld.js';
import { parseOpenApi } from '../../src/readiness/analysis/openapi.js';
import type { HttpResponse } from '../../src/net/http-client.js';
import type { ScanContext } from '../../src/readiness/types.js';
import { RICH_HOME, GOOD_ROUTES, OPENAPI_GOOD } from '../support/fixtures.js';
import { scanRoutes, partialResponse, partialContext } from '../support/readiness.js';

function jsonResponse(body: unknown, status = 200): HttpResponse {
  return partialResponse({
    ok: status >= 200 && status < 300,
    status,
    body: JSON.stringify(body),
    headers: { text: (): string => 'application/json', has: (): boolean => false },
    failure: null,
  });
}

const absent = partialResponse({
  ok: false,
  status: 404,
  body: '',
  headers: { text: (): string => '' },
  failure: null,
});

function contextWith(resources: Record<string, HttpResponse>): ScanContext {
  const all: Record<string, HttpResponse> = {};
  for (const key of [
    'llms',
    'openapi',
    'openapiWellKnown',
    'swagger',
    'apiDocs',
    'openapiYaml',
    'apiCatalog',
    'oauthProtectedResource',
    'oauthAuthorizationServer',
    'ucp',
    'acp',
    'mcpJson',
    'mcpCard',
  ]) {
    all[key] = resources[key] ?? absent;
  }
  return partialContext({
    origin: 'https://x.example',
    openapi: null,
    text: '',
    document: { links: (): [] => [], inlineScriptBodies: (): [] => [], elements: (): [] => [] },
    jsonLd: { types: new Set<string>() },
    resources: all,
    linkedApiDescriptions: [],
  });
}

describe('autocomplete detail tokens follow the grammar', () => {
  it('accepts the shapes the spec allows', () => {
    for (const value of [
      'email',
      'shipping given-name',
      'section-blue billing address-line1',
      'home tel',
      'work email',
      'mobile tel-national',
      'email webauthn',
      'shipping home tel',
    ]) {
      assert.equal(namesFieldPurpose(value), true, value);
    }
  });

  it('rejects tokens in the wrong order or an invalid combination', () => {
    // A check of the tokens as a set would accept each of these.
    for (const value of [
      'email shipping',
      'home given-name',
      'webauthn email',
      'shipping billing email',
      'home work tel',
      'tel section-a',
      'email email',
      'on',
      'off',
      '',
    ]) {
      assert.equal(namesFieldPurpose(value), false, value);
    }
  });
});

describe('security headers with present but meaningless values', () => {
  async function hsts(value: string): Promise<string> {
    const report = await scanRoutes(
      'https://h.example',
      {
        '/': {
          headers: { 'content-type': 'text/html', 'strict-transport-security': value },
          chunks: [RICH_HOME],
        },
      },
      { uaProbes: false },
    );
    const check = report.checks.find((entry) => entry.id === 'https-transport');
    return `${check?.status ?? 'missing'}: ${check?.evidence ?? ''}`;
  }

  it('does not credit a malformed HSTS header', async () => {
    assert.match(await hsts('max-age=31536000'), /^pass/);
    assert.match(await hsts('max-age="31536000"; includeSubDomains'), /^pass/);
    // Duplicate directive: invalid per RFC 6797 §6.1, and ignored by browsers.
    assert.match(await hsts('max-age=abc; max-age=31536000'), /^partial/);
    assert.match(await hsts('max-age=1e9'), /^partial/);
    assert.match(await hsts('max-age=; includeSubDomains'), /^partial/);
    assert.match(await hsts('includeSubDomains'), /^partial/);
    // Two HSTS headers arrive joined with a comma; the first is the one a UA
    // honours. Reading the pair as one header called it "no valid max-age".
    assert.match(await hsts('max-age=31536000, max-age=31536000'), /^pass/);
    assert.match(await hsts('max-age=31536000; includeSubDomains, max-age=600'), /^pass/);
  });
});

describe('JSON documents are typed, not merely present', () => {
  it('does not treat an empty object at a well-known path as an API or a shop', () => {
    const empty = jsonResponse({});
    assert.equal(
      hasApiSurface(contextWith({ apiCatalog: empty, oauthAuthorizationServer: empty })),
      false,
    );
    assert.equal(looksLikeCommerce(contextWith({ ucp: empty, acp: empty })), false);
    const real = jsonResponse({
      issuer: 'https://x.example',
      authorization_endpoint: 'https://x.example/a',
      token_endpoint: 'https://x.example/t',
    });
    assert.equal(hasApiSurface(contextWith({ oauthAuthorizationServer: real })), true);
  });

  it('requires a dateModified that is a plausible date', () => {
    assert.equal(hasPlausibleDateDeep({ dateModified: '2024-03-01' }, 'dateModified'), true);
    assert.equal(
      hasPlausibleDateDeep(
        { '@graph': [{ dateModified: '2024-03-01T10:00:00Z' }] },
        'dateModified',
      ),
      true,
    );
    for (const bad of ['', 'TBD', '0000', '1970-01-01', '9999-01-01', 42, null]) {
      assert.equal(hasPlausibleDateDeep({ dateModified: bad }, 'dateModified'), false, String(bad));
    }
  });

  it('does not count a $ref to a response without a schema as a typed error', async () => {
    const spec = JSON.parse(OPENAPI_GOOD) as Record<string, unknown>;
    const paths = {
      '/x': {
        get: {
          operationId: 'x',
          description: 'Returns the x thing',
          responses: {
            '200': { description: 'ok' },
            '404': { $ref: '#/components/responses/Empty' },
          },
        },
      },
    };
    const withEmpty = {
      ...spec,
      paths,
      components: { responses: { Empty: { description: 'nothing typed' } } },
    };
    const withTyped = {
      ...spec,
      paths,
      components: {
        responses: {
          Empty: {
            description: 'typed',
            content: { 'application/json': { schema: { type: 'object' } } },
          },
        },
      },
    };
    const withMissing = { ...spec, paths, components: { responses: {} } };
    assert.equal((await parseOpenApi(jsonResponse(withEmpty)))?.typedErrorPercent, 0);
    assert.equal((await parseOpenApi(jsonResponse(withMissing)))?.typedErrorPercent, 0);
    assert.equal((await parseOpenApi(jsonResponse(withTyped)))?.typedErrorPercent, 100);
  });

  it('reports what the validator objects to, and still summarises the document', async () => {
    const invalid = {
      openapi: '3.1.0',
      paths: {
        '/a': {
          get: { operationId: 'a', description: 'Does the a thing', responses: { '200': {} } },
        },
      },
    };
    const summary = await parseOpenApi(jsonResponse(invalid));
    assert.ok(summary !== null);
    assert.equal(summary.operationCount, 1);
    assert.equal(typeof summary.validationProblem, 'string');
    const valid = await parseOpenApi(jsonResponse(JSON.parse(OPENAPI_GOOD)));
    assert.equal(valid?.validationProblem, null);
  });

  it('never follows a $ref out of the document', async () => {
    // A dereferencer follows URLs and file paths by default. A stranger's spec
    // pointing at a metadata address, or at a file on the scanner's host, must
    // reach neither; the response behind it is simply not credited.
    const { createServer } = await import('node:http');
    let hits = 0;
    const server = createServer((_request, response) => {
      hits += 1;
      response.end('{}');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('no port');
    try {
      const spec = {
        openapi: '3.0.0',
        info: { title: 'x', version: '1' },
        paths: {
          '/p': {
            get: {
              operationId: 'p',
              description: 'Points elsewhere for its errors',
              responses: {
                '200': { description: 'ok' },
                '500': { $ref: `http://127.0.0.1:${address.port}/err.json#/r` },
                '404': { $ref: 'file:///etc/hostname' },
                '400': { $ref: '/etc/hostname' },
              },
            },
          },
        },
      };
      const summary = await parseOpenApi(jsonResponse(spec));
      assert.equal(hits, 0, 'the scanner fetched a URL named by the document');
      assert.equal(summary?.typedErrorPercent, 0);
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    }
  });
});

describe('Organization schema fields are typed', () => {
  async function organization(node: Record<string, unknown>): Promise<string> {
    const home = RICH_HOME.replace(/<script type="application\/ld\+json">[\s\S]*?<\/script>/, '') // drop the fixture's own
      .replace(
        '</head>',
        `<script type="application/ld+json">${JSON.stringify({ '@context': 'https://schema.org', '@type': 'Organization', ...node })}</script></head>`,
      );
    const report = await scanRoutes(
      'https://o.example',
      { ...GOOD_ROUTES, '/': { headers: { 'content-type': 'text/html' }, chunks: [home] } },
      { uaProbes: false },
    );
    const check = report.checks.find((entry) => entry.id === 'org-schema-completeness');
    return `${check?.status ?? 'missing'}: ${check?.evidence ?? ''}`;
  }

  it('does not credit a field of the wrong type', async () => {
    const good = {
      name: 'Acme',
      url: 'https://o.example',
      sameAs: ['https://x.com/acme'],
      contactPoint: { telephone: '+1' },
      address: { streetAddress: '1 Main' },
    };
    assert.match(await organization(good), /^pass/);
    const wrong = {
      name: 42,
      url: 'https://o.example',
      sameAs: { not: 'a list' },
      contactPoint: 'call us',
      address: 7,
    };
    const result = await organization(wrong);
    assert.doesNotMatch(result, /^pass/);
    assert.match(result, /Missing: name/);
  });
});
