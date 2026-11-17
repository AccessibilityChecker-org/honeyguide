/**
 * The summary and the validation problem that swagger-parser gives for each
 * kind of document. A new version of the library must not change them unseen.
 */

import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import SwaggerParser from '@apidevtools/swagger-parser';
import { describe, it, vi } from 'vitest';

import { parseOpenApi } from '../../src/readiness/analysis/openapi.js';
import type { ReadinessCheck, ReadinessReport } from '../../src/readiness/report.js';
import { RICH_HOME } from '../support/fixtures.js';
import type { StubResponseSpec } from '../support/net.js';
import { checksById, scanRoutes, partialResponse } from '../support/readiness.js';

const DOCUMENT_URL = 'https://api.example/openapi.json';
const NO_API = 'the scanner found no sign of an API on the site, so this check does not apply';
const NOT_VALIDATED =
  'the scanner has no schema for OpenAPI 3.2.0 and did not validate the document';

const summarize = (spec: unknown): ReturnType<typeof parseOpenApi> =>
  parseOpenApi(
    partialResponse({
      ok: true,
      status: 200,
      url: DOCUMENT_URL,
      body: JSON.stringify(spec),
      headers: { text: (): string => 'application/json', has: (): boolean => false },
      failure: null,
    }),
  );

const TYPED_ERROR = {
  description: 'The request failed',
  content: { 'application/json': { schema: { type: 'object' } } },
};

const OPERATION = {
  operationId: 'listItems',
  description: 'List the items in the catalog.',
  responses: { '200': { description: 'The items' }, '404': TYPED_ERROR },
};

const OPENAPI_30 = {
  openapi: '3.0.3',
  info: { title: 'Items', version: '1.0.0' },
  paths: { '/items': { get: OPERATION } },
  components: {
    securitySchemes: {
      oauth: {
        type: 'oauth2',
        flows: {
          clientCredentials: {
            tokenUrl: 'https://items.example/token',
            scopes: { 'items:read': 'Read the items' },
          },
        },
      },
    },
  },
};

const SWAGGER_20 = {
  swagger: '2.0',
  info: { title: 'Items', version: '1.0.0' },
  paths: {
    '/items': {
      get: {
        operationId: 'listItems',
        description: 'List the items in the catalog.',
        responses: {
          '200': { description: 'The items' },
          '404': { description: 'No item', schema: { type: 'object' } },
        },
      },
    },
  },
};

const VALID_SUMMARY = {
  url: DOCUMENT_URL,
  operationCount: 1,
  operationIdPercent: 100,
  duplicateOperationIds: [],
  describedPercent: 100,
  typedErrorPercent: 100,
  scopes: [],
  validationProblem: null,
  unvalidatedVersion: null,
};

/** A document with one operation whose 404 response is the given value. */
const withNotFound = (notFound: unknown, components: unknown = {}): unknown => ({
  openapi: '3.0.3',
  info: { title: 'Items', version: '1.0.0' },
  paths: {
    '/items': {
      get: { ...OPERATION, responses: { '200': { description: 'The items' }, '404': notFound } },
    },
  },
  components,
});

describe('a valid document has no validation problem', () => {
  it('summarises OpenAPI 3.0 and 3.1', async () => {
    const expected = { ...VALID_SUMMARY, scopes: ['items:read'] };
    assert.deepEqual(await summarize(OPENAPI_30), expected);
    assert.deepEqual(await summarize({ ...OPENAPI_30, openapi: '3.1.0', webhooks: {} }), expected);
  });

  it('summarises Swagger 2.0, which has no media types to credit', async () => {
    assert.deepEqual(await summarize(SWAGGER_20), { ...VALID_SUMMARY, typedErrorPercent: 0 });
  });

  it('counts a trace operation, which a Path Item of OpenAPI 3.x permits', async () => {
    const traced = { get: OPERATION, trace: { ...OPERATION, operationId: 'traceItems' } };
    const summary = await summarize({ ...OPENAPI_30, paths: { '/items': traced } });
    assert.deepEqual(summary, { ...VALID_SUMMARY, operationCount: 2, scopes: ['items:read'] });
  });
});

describe('an invalid document keeps its summary and names the first problem', () => {
  it('names the missing field of each document kind', async () => {
    for (const document of [OPENAPI_30, { ...OPENAPI_30, openapi: '3.1.0' }, SWAGGER_20]) {
      const { info: _info, ...spec } = document;
      const summary = await summarize(spec);
      assert.equal(summary?.operationCount, 1);
      assert.equal(summary.validationProblem, "document must have required property 'info'");
    }
  });

  it('names the place of a problem below the root', async () => {
    const summary = await summarize(withNotFound({ content: {} }));
    assert.equal(
      summary?.validationProblem,
      "/paths/~1items/get/responses/404 must have required property 'description'",
    );
  });

  it('names a version that is not a 3.x version, and does not read a $ref of it', async () => {
    for (const version of ['4.0.0', '13.2.0', '3.2.0-rc1']) {
      const spec = withNotFound(
        { $ref: '#/components/responses/NotFound' },
        { responses: { NotFound: TYPED_ERROR } },
      );
      const summary = await summarize({ ...(spec as object), openapi: version });
      assert.equal(summary?.operationCount, 1);
      assert.equal(summary.typedErrorPercent, 0);
      assert.equal(summary.unvalidatedVersion, null);
      assert.ok(
        summary.validationProblem?.startsWith(`Unsupported OpenAPI version: ${version}.`),
        version,
      );
    }
  });

  it('names a duplicate operationId in Swagger 2.0', async () => {
    const spec = {
      ...SWAGGER_20,
      paths: { ...SWAGGER_20.paths, '/more': SWAGGER_20.paths['/items'] },
    };
    const summary = await summarize(spec);
    assert.deepEqual(summary?.duplicateOperationIds, ['listItems']);
    assert.equal(
      summary?.validationProblem,
      "Validation failed. Duplicate operation id 'listItems'",
    );
  });

  it('names a general problem when the error of the library has no message', async () => {
    const validate = vi.spyOn(SwaggerParser, 'validate').mockRejectedValueOnce(new Error(''));
    try {
      const summary = await summarize(OPENAPI_30);
      assert.equal(summary?.validationProblem, 'invalid OpenAPI document');
    } finally {
      validate.mockRestore();
    }
  });
});

describe('a document that the specification permits and the library refuses', () => {
  const NOT_FOUND = { $ref: '#/components/responses/NotFound' };
  const COMPONENTS = { responses: { NotFound: TYPED_ERROR } };

  it('does not validate OpenAPI 3.2, and still reads a $ref', async () => {
    for (const version of ['3.2.0', '3.2.1', '3.10.0']) {
      const spec = { ...(withNotFound(NOT_FOUND, COMPONENTS) as object), openapi: version };
      assert.deepEqual(
        await summarize(spec),
        { ...VALID_SUMMARY, unvalidatedVersion: version },
        version,
      );
    }
  });

  it('validates an OpenAPI 3.1 document that has `components` and no `paths`', async () => {
    const spec = { openapi: '3.1.0', info: OPENAPI_30.info, components: COMPONENTS };
    const summary = await summarize(spec);
    assert.equal(summary?.operationCount, 0);
    assert.equal(summary.validationProblem, null);
    assert.equal(summary.unvalidatedVersion, null);

    const invalid = await summarize({ ...spec, components: { responses: { NotFound: {} } } });
    assert.equal(
      invalid?.validationProblem,
      "/components/responses/NotFound must have required property 'description'",
    );
  });

  it('validates the `webhooks` of a document that has no `paths`', async () => {
    const summary = await summarize({
      openapi: '3.1.0',
      info: OPENAPI_30.info,
      components: COMPONENTS,
      webhooks: { itemAdded: { post: { responses: { '200': {} } } } },
    });
    assert.equal(
      summary?.validationProblem,
      "/webhooks/itemAdded/post/responses/200 must have required property 'description'",
    );
  });

  it('still refuses a document with no `paths` that the specification does not permit', async () => {
    for (const spec of [
      { openapi: '3.1.0', info: OPENAPI_30.info },
      { openapi: '3.1.0', info: OPENAPI_30.info, components: [] },
      { openapi: '3.0.3', info: OPENAPI_30.info, components: COMPONENTS },
    ]) {
      const summary = await summarize(spec);
      assert.notEqual(summary?.validationProblem, null, JSON.stringify(spec));
      assert.equal(summary?.unvalidatedVersion, null);
    }
  });

  it('says in the evidence of both checks that the version is not validated', async () => {
    const spec = { ...(withNotFound(NOT_FOUND, COMPONENTS) as object), openapi: '3.2.0' };
    const checks = await scanDocument(JSON.stringify(spec));
    assert.equal(
      checks['openapi-spec']?.evidence,
      `${DOCUMENT_URL} is an OpenAPI document with 1 operations; ${NOT_VALIDATED}`,
    );
    assert.equal(checks['openapi-spec']?.status, 'pass');
    assert.equal(
      checks['openapi-quality']?.evidence,
      `${DOCUMENT_URL} has 1 operations: 100% have an operationId of their own, 100% have a description, and 100% have a 4xx or 5xx response with a body schema; ${NOT_VALIDATED}`,
    );
    assert.equal(checks['openapi-quality']?.status, 'pass');

    const sloppy = { openapi: '3.2.0', info: OPENAPI_30.info, paths: { '/a': { get: {} } } };
    const failed = await scanDocument(JSON.stringify(sloppy));
    assert.equal(failed['openapi-quality']?.status, 'fail');
    assert.equal(
      failed['openapi-quality']?.evidence,
      `${DOCUMENT_URL}: only 0% of the operations have an operationId; only 0% of the operations have a description; ` +
        `only 0% of the operations have a 4xx or 5xx response with a body schema; ${NOT_VALIDATED}`,
    );
  });
});

describe('a $ref inside the document', () => {
  it('reads the response that a plain, an escaped or a percent-encoded pointer names', async () => {
    for (const [pointer, name] of [
      ['NotFound', 'NotFound'],
      ['a~1b~0c', 'a/b~c'],
      ['Not%20Found', 'Not Found'],
    ] as const) {
      const spec = withNotFound(
        { $ref: `#/components/responses/${pointer}` },
        { responses: { [name]: TYPED_ERROR } },
      );
      assert.deepEqual(await summarize(spec), VALID_SUMMARY, pointer);
    }
  });

  it('gives no credit for a $ref to nothing or to `__proto__`, and names it', async () => {
    for (const name of ['Missing', '__proto__']) {
      const summary = await summarize(
        withNotFound({ $ref: `#/components/responses/${name}` }, { responses: {} }),
      );
      assert.equal(summary?.operationCount, 1);
      assert.equal(summary.typedErrorPercent, 0);
      assert.equal(
        summary.validationProblem,
        `Missing $ref pointer "#/components/responses/${name}". Token "${name}" does not exist.`,
      );
    }
  });

  it('summarises a schema that refers to itself', async () => {
    const node = {
      type: 'object',
      properties: { children: { type: 'array', items: { $ref: '#/components/schemas/Node' } } },
    };
    const spec = withNotFound(
      {
        description: 'No item',
        content: { 'application/json': { schema: { $ref: '#/components/schemas/Node' } } },
      },
      { schemas: { Node: node } },
    );
    assert.deepEqual(await summarize(spec), VALID_SUMMARY);
  });
});

describe('a $ref out of the document', () => {
  // Each target holds a typed response. A summary with credit for it shows
  // that the library read the target.
  async function withTargets(
    run: (targets: { http: string; file: string; path: string }) => Promise<void>,
  ): Promise<number> {
    let hits = 0;
    const server = createServer((_request, reply) => {
      hits += 1;
      reply.setHeader('content-type', 'application/json');
      reply.end(JSON.stringify({ r: TYPED_ERROR }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('no port');
    const directory = await mkdtemp(join(tmpdir(), 'honeyguide-ref-'));
    const path = join(directory, 'err.json');
    await writeFile(path, JSON.stringify({ r: TYPED_ERROR }));
    try {
      await run({
        http: `http://127.0.0.1:${address.port}/err.json#/r`,
        file: `${pathToFileURL(path).href}#/r`,
        path: `${path}#/r`,
      });
    } finally {
      await rm(directory, { recursive: true });
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    }
    return hits;
  }

  for (const kind of ['http', 'file', 'path'] as const) {
    it(`does not read a ${kind} target from a valid document`, async () => {
      const hits = await withTargets(async (targets) => {
        const summary = await summarize(withNotFound({ $ref: targets[kind] }));
        assert.equal(summary?.typedErrorPercent, 0);
        assert.equal(summary?.validationProblem, null);
      });
      assert.equal(hits, 0);
    });

    it(`does not read a ${kind} target from an invalid document`, async () => {
      const hits = await withTargets(async (targets) => {
        const { info: _info, ...spec } = withNotFound({ $ref: targets[kind] }) as {
          info: unknown;
        };
        const summary = await summarize(spec);
        assert.equal(summary?.typedErrorPercent, 0);
        assert.equal(summary?.validationProblem, "document must have required property 'info'");
      });
      assert.equal(hits, 0);
    });
  }

  it('does not read a target that a Swagger 2.0 document names', async () => {
    const hits = await withTargets(async (targets) => {
      const spec = {
        ...SWAGGER_20,
        paths: { '/items': { $ref: targets.http }, '/more': { $ref: targets.file } },
      };
      const summary = await summarize(spec);
      assert.equal(summary?.operationCount, 0);
      assert.equal(summary.validationProblem, null);
    });
    assert.equal(hits, 0);
  });

  for (const kind of ['http', 'file', 'path'] as const) {
    it(`does not read a ${kind} target that a YAML document names`, async () => {
      const hits = await withTargets(async (targets) => {
        const body = YAML_30.replace('#/components/responses/NotFound', targets[kind]);
        const summary = await summarizeText(body);
        assert.equal(summary?.operationCount, 1);
        assert.equal(summary.typedErrorPercent, 0);
      });
      assert.equal(hits, 0);
    });
  }
});

/** The YAML form of `OPENAPI_30` with the 404 response behind a `$ref`, as a person writes it. */
const YAML_30 = `# The catalog API
info:
  title: Items
  version: "1.0.0"
"openapi": 3.0.3
paths:
  /items:
    get:
      operationId: listItems
      description: >-
        List the items
        in the catalog.
      responses:
        "200":
          description: The items
        404:
          $ref: '#/components/responses/NotFound'
components:
  responses:
    NotFound:
      description: The request failed
      content:
        application/json:
          schema: { type: object }
`;

const summarizeText = (body: string): ReturnType<typeof parseOpenApi> =>
  parseOpenApi(
    partialResponse({ ok: true, status: 200, url: DOCUMENT_URL, body, truncated: false }),
  );

describe('a YAML document', () => {
  it('gets the summary that the same document gets as JSON', async () => {
    assert.deepEqual(await summarizeText(YAML_30), VALID_SUMMARY);
    assert.deepEqual(await summarizeText(`\n\n${YAML_30}`), VALID_SUMMARY);
    assert.deepEqual(
      await summarizeText(YAML_30.replace('"openapi": 3.0.3', 'openapi : 3.0.3')),
      VALID_SUMMARY,
    );
    const swagger =
      "swagger: '2.0'\ninfo: { title: Items, version: '1.0.0' }\npaths:\n  /items:\n    get:\n" +
      '      operationId: listItems\n      description: List the items in the catalog.\n' +
      '      responses: { "200": { description: The items } }\n';
    assert.deepEqual(await summarizeText(swagger), { ...VALID_SUMMARY, typedErrorPercent: 0 });
  });

  it('keeps the validation problem and the version note of the library', async () => {
    const invalid = await summarizeText(YAML_30.replace('  title: Items\n', ''));
    assert.equal(invalid?.validationProblem, "/info must have required property 'title'");

    const later = await summarizeText(YAML_30.replace('3.0.3', '3.2.0'));
    assert.deepEqual(later, { ...VALID_SUMMARY, unvalidatedVersion: '3.2.0' });

    const numeric = await summarizeText(YAML_30.replace('"1.0.0"', '1.0'));
    assert.equal(numeric?.operationCount, 1);
    assert.equal(
      numeric.validationProblem,
      'API version number must be a string (e.g. "1.0.0") not a number.',
    );
  });

  it('reads a value that an alias names', async () => {
    const body = YAML_30.replace('description: The items', 'description: &text The items').replace(
      'description: The request failed',
      'description: *text',
    );
    assert.deepEqual(await summarizeText(body), VALID_SUMMARY);
  });

  it('keeps a `__proto__` key as a key', async () => {
    const summary = await summarizeText(`${YAML_30}__proto__:\n  polluted: true\n`);
    assert.equal(summary?.validationProblem, 'document must NOT have additional properties');
    assert.equal(({} as { polluted?: unknown }).polluted, undefined);
  });

  it('is not a document when it is not a YAML mapping', async () => {
    for (const body of [
      'openapi: 3.0.3\ninfo: [unclosed\n',
      'openapi: 3.0.3\nopenapi: 3.1.0\npaths: {}\n',
      'openapi: 3.0.3\npaths:\n\t/items: {}\n',
    ]) {
      assert.equal(await summarizeText(body), null, body);
    }
  });

  it('is read at each OpenAPI path', async () => {
    for (const path of ['/openapi.json', '/.well-known/openapi.json', '/openapi.yaml']) {
      const report = await scanRoutes('https://api.example', {
        '/': HOME,
        [path]: { headers: { 'content-type': 'application/yaml' }, chunks: [YAML_30] },
      });
      const checks = checksById(report);
      assert.equal(
        checks['openapi-spec']?.evidence,
        `https://api.example${path} is an OpenAPI document with 1 operations`,
        path,
      );
      assert.equal(checks['openapi-quality']?.status, 'pass', path);
    }
  });

  it('does not take the body of a 404 response for a document', async () => {
    const report = await scanRoutes('https://api.example', {
      '/': HOME,
      '/openapi.yaml': { status: 404, chunks: [YAML_30] },
    });
    assert.equal(checksById(report)['openapi-spec']?.evidence, NO_API);
  });

  it('says which syntax a document that does not parse has', async () => {
    const report = await scanRoutes('https://api.example', {
      '/': HOME,
      '/openapi.yaml': { chunks: ['openapi: 3.0.3\ninfo: [unclosed\n'] },
    });
    const spec = checksById(report)['openapi-spec'];
    assert.equal(spec?.status, 'partial');
    assert.equal(
      spec.evidence,
      'https://api.example/openapi.yaml names an OpenAPI version, and the scanner cannot parse it as YAML',
    );
    assert.equal(
      checksById(report)['oauth-discovery']?.evidence,
      'the scanner found no OAuth or OpenID Connect discovery metadata: ' +
        'https://api.example/.well-known/oauth-authorization-server answered HTTP 404; ' +
        'https://api.example/.well-known/openid-configuration answered HTTP 404; ' +
        'https://api.example/.well-known/oauth-protected-resource answered HTTP 404',
    );
  });

  it('prefers a JSON document to the YAML document', async () => {
    const report = await scanRoutes('https://api.example', {
      '/': HOME,
      '/openapi.yaml': { chunks: [YAML_30] },
      '/.well-known/openapi.json': { chunks: [JSON.stringify(SWAGGER_20)] },
    });
    assert.equal(checksById(report)['openapi-quality']?.status, 'partial');
  });

  it('counts a cut YAML document as published only when the read part has the version key', async () => {
    const paths = Array.from({ length: 4000 }, (_, index) => `  /items/${index}: {}\n`).join('');
    const scanCut = async (body: string): Promise<Record<string, ReadinessCheck>> =>
      checksById(
        await scanRoutes(
          'https://api.example',
          { '/': HOME, '/openapi.yaml': { chunks: [body] } },
          { maxResponseBytes: 16 * 1024 },
        ),
      );

    const withKey = await scanCut(`openapi: 3.0.3\npaths:\n${paths}`);
    assert.equal(withKey['openapi-spec']?.status, 'pass');
    assert.match(withKey['openapi-spec'].evidence, /read only the first 16384 bytes/);
    assert.equal(withKey['openapi-quality']?.unmeasured, true);

    const keyAfterCap = await scanCut(`paths:\n${paths}openapi: 3.0.3\n`);
    for (const id of ['openapi-spec', 'openapi-quality']) {
      assert.equal(keyAfterCap[id]?.unmeasured, true, id);
      assert.match(keyAfterCap[id].evidence, /is larger than 16384 bytes/, id);
    }
  });

  it('does not take text or HTML that names the key for a document', async () => {
    for (const body of [
      'The file openapi: 3.0.3 is not here.\n',
      '<html><body><pre>\nopenapi: 3.0.3\npaths: {}\n</pre></body></html>',
      '# Not found\n  openapi: 3.0.3\n',
      'openapi-docs: https://api.example/docs\n',
    ]) {
      const report = await scanRoutes('https://api.example', {
        '/': HOME,
        '/openapi.yaml': { chunks: [body] },
      });
      assert.equal(checksById(report)['openapi-spec']?.evidence, NO_API, body);
    }
  });
});

/**
 * A valid document with `levels` schemas, where each schema holds two
 * references to the next one.
 */
function doublingSchemas(levels: number): unknown {
  const schemas: Record<string, unknown> = { [`s${levels}`]: { type: 'string' } };
  for (let level = 0; level < levels; level += 1) {
    const next = { $ref: `#/components/schemas/s${level + 1}` };
    schemas[`s${level}`] = { type: 'object', properties: { a: next, b: next } };
  }
  const schema = { $ref: '#/components/schemas/s0' };
  return withNotFound(
    { description: 'No item', content: { 'application/json': { schema } } },
    { schemas },
  );
}

describe('a document whose references multiply its values', () => {
  it('is not validated when the resolver cannot end in time', async () => {
    const summary = await summarize(doublingSchemas(40));
    assert.equal(summary?.operationCount, 1);
    assert.equal(
      summary.validationProblem,
      'its references resolve to more values than the scanner validates',
    );
  });

  it('is not validated in a version that the library does not validate', async () => {
    const spec = { ...(doublingSchemas(40) as object), openapi: '3.2.0' };
    const summary = await summarize(spec);
    assert.equal(summary?.operationCount, 1);
    assert.equal(summary.unvalidatedVersion, '3.2.0');
  });

  it('is validated when the resolver ends in time', async () => {
    assert.deepEqual(await summarize(doublingSchemas(12)), VALID_SUMMARY);
  });
});

/** `count` query parameters, each with its own name. */
const queryParameters = (count: number): unknown[] =>
  Array.from({ length: count }, (_, index) => ({
    name: `p${index}`,
    in: 'query',
    schema: { type: 'string' },
  }));

/** `OPENAPI_30` with one more path for each value, where the value is the `parameters` of its operation. */
const withParameters = (...lists: unknown[]): Record<string, unknown> => ({
  ...OPENAPI_30,
  paths: {
    ...OPENAPI_30.paths,
    ...Object.fromEntries(
      lists.map((parameters, index) => [
        `/lists/${index}`,
        { get: { ...OPERATION, operationId: `list${index}`, parameters } },
      ]),
    ),
  },
});

describe('a document with a long list of objects', () => {
  const TOO_LONG = 'a list of objects is longer than the scanner validates';

  it('is not validated, and keeps its summary', async () => {
    const summary = await summarize(withParameters(queryParameters(4_000)));
    assert.equal(summary?.operationCount, 2);
    assert.equal(summary.validationProblem, TOO_LONG);
  });

  it('is not validated when references repeat a shorter list', async () => {
    const shared = { $ref: '#/x-parameters' };
    const spec = {
      ...withParameters(...Array.from({ length: 20 }, () => shared)),
      'x-parameters': queryParameters(1_000),
    };
    assert.equal((await summarize(spec))?.validationProblem, TOO_LONG);
  });

  it('is validated when the list is short', async () => {
    const summary = await summarize(withParameters(queryParameters(1_000)));
    assert.equal(summary?.operationCount, 2);
    assert.equal(summary.validationProblem, null);
  });
});

describe('a hostile YAML document', () => {
  // No test here measures time. A document that expands reaches no validator:
  // a validator that walks the 9^30 values of the first document never ends.
  it('is not a document when aliases multiply its values', async () => {
    const lines = ['a0: &a0 [lol, lol, lol, lol, lol, lol, lol, lol, lol]'];
    for (let level = 1; level <= 30; level += 1) {
      const alias = `*a${level - 1}`;
      lines.push(`a${level}: &a${level} [${Array.from({ length: 9 }, () => alias).join(', ')}]`);
    }
    const body = `openapi: 3.0.3\ninfo: { title: Items, version: "1" }\npaths: {}\n${lines.join('\n')}\n`;
    assert.equal(await summarizeText(body), null);
  });

  it('is not a document when an alias makes a cycle', async () => {
    assert.equal(await summarizeText('openapi: 3.0.3\npaths: &paths\n  /items: *paths\n'), null);
  });

  it('is not a document when it is deeper than the parser permits', async () => {
    const depth = 50_000;
    const flow = `openapi: 3.0.3\npaths: ${'['.repeat(depth)}${']'.repeat(depth)}\n`;
    assert.equal(await summarizeText(flow), null);
    const block = Array.from({ length: 2000 }, (_, level) => `${' '.repeat(level)}a:`).join('\n');
    assert.equal(await summarizeText(`openapi: 3.0.3\n${block}\n`), null);
  });

  it('reads each operation of a 2 MiB document', async () => {
    const operation =
      '    get:\n      operationId: listItems@\n      description: List the items in the catalog.\n' +
      '      responses:\n        "200":\n          description: The items\n';
    const count = Math.ceil((2 * 1024 * 1024) / operation.length);
    const paths = Array.from(
      { length: count },
      (_, index) => `  /items/${index}:\n${operation.replace('@', String(index))}`,
    ).join('');
    const body = `openapi: 3.0.3\ninfo: { title: Items, version: "1" }\npaths:\n${paths}`;
    assert.ok(body.length >= 2 * 1024 * 1024);
    const summary = await summarizeText(body);
    assert.equal(summary?.operationCount, count);
    assert.equal(summary.validationProblem, null);
  });
});

/**
 * A valid document of at least `bytes` bytes, with HTML in each description.
 * `tail` puts the `openapi` key at the end.
 */
function documentOf(bytes: number, tail = false): string {
  const paths: Record<string, unknown> = {};
  const operationBytes = JSON.stringify(OPERATION).length;
  for (let index = 0; index * operationBytes < bytes; index += 1) {
    paths[`/items/${index}`] = {
      get: {
        ...OPERATION,
        operationId: `listItems${index}`,
        description: 'List the <b>items</b>.',
      },
    };
  }
  const info = { title: 'Items', version: '1.0.0' };
  return JSON.stringify(
    tail ? { paths, info, openapi: '3.0.3' } : { openapi: '3.0.3', info, paths },
  );
}

const HOME = { headers: { 'content-type': 'text/html' }, chunks: [RICH_HOME] };

async function scanDocument(
  body: string,
  maxResponseBytes?: number,
): Promise<Record<string, ReadinessCheck>> {
  return checksById(await reportFor(body, maxResponseBytes));
}

function reportFor(body: string, maxResponseBytes?: number): Promise<ReadinessReport> {
  return scanRoutes(
    'https://api.example',
    { '/': HOME, '/openapi.json': { chunks: [body] } },
    maxResponseBytes === undefined ? {} : { maxResponseBytes },
  );
}

describe('a large document', () => {
  it('reads a document that has the `openapi` key after 2,000 characters', async () => {
    const body = documentOf(4 * 1024, true);
    assert.ok(body.indexOf('"openapi"') > 2000);
    const checks = await scanDocument(body);
    assert.match(
      checks['openapi-spec']?.evidence ?? '',
      /openapi\.json is an OpenAPI document with \d+ operations$/,
    );
    assert.equal(checks['openapi-quality']?.status, 'pass');
  });

  it('reads a document of 1 MiB that starts with white space', async () => {
    const checks = await scanDocument(`\n  ${documentOf(1024 * 1024)}`);
    assert.equal(checks['openapi-spec']?.status, 'pass');
    assert.equal(checks['openapi-quality']?.status, 'pass');
  });

  const CAP = 64 * 1024;
  const WARNING = (path: string): string =>
    `https://api.example${path} was larger than the response cap, so the OpenAPI checks did not read it`;
  const PUBLISHED = `is an OpenAPI document. The scanner read only the first ${CAP} bytes (raise maxResponseBytes).`;
  const NOT_MEASURED = `is larger than ${CAP} bytes, and the scanner read only that part (raise maxResponseBytes)`;
  const JSON_TYPE = { 'content-type': 'application/vnd.oai.openapi+json' };

  function cutReport(route: StubResponseSpec, path = '/openapi.json'): Promise<ReadinessReport> {
    return scanRoutes(
      'https://api.example',
      { '/': HOME, [path]: route },
      { maxResponseBytes: CAP },
    );
  }

  for (const [what, route, path] of [
    ['has the `openapi` key', { chunks: [documentOf(200 * 1024)] }, '/openapi.json'],
    [
      'has the `openapi` key, on the well-known path',
      { chunks: [documentOf(200 * 1024)] },
      '/.well-known/openapi.json',
    ],
    [
      'is a JSON object with a JSON content type',
      { headers: JSON_TYPE, chunks: [documentOf(200 * 1024, true)] },
      '/openapi.json',
    ],
  ] as const) {
    it(`counts a cut document as published when the read part ${what}`, async () => {
      const report = await cutReport(route, path);
      assert.deepEqual(report.warnings, [WARNING(path)]);
      const checks = checksById(report);
      assert.equal(checks['openapi-spec']?.status, 'pass');
      assert.equal(checks['openapi-spec']?.unmeasured, undefined);
      assert.equal(checks['openapi-spec']?.evidence, `https://api.example${path} ${PUBLISHED}`);
      assert.equal(checks['openapi-quality']?.status, 'na');
      assert.equal(checks['openapi-quality']?.unmeasured, true);
      assert.equal(
        checks['openapi-quality']?.evidence,
        `not measured: https://api.example${path} ${NOT_MEASURED}`,
      );
      assert.notEqual(checks['oauth-discovery']?.evidence, NO_API);
    });
  }

  for (const [what, route] of [
    [
      'a JSON object with no key and no JSON content type',
      { chunks: [documentOf(200 * 1024, true)] },
    ],
    [
      'a JSON array with a JSON content type',
      { headers: JSON_TYPE, chunks: [`[${documentOf(200 * 1024)}]`] },
    ],
  ] as const) {
    it(`does not measure a cut body that is ${what}`, async () => {
      const report = await cutReport(route);
      assert.deepEqual(report.warnings, [WARNING('/openapi.json')]);
      const checks = checksById(report);
      for (const id of ['openapi-spec', 'openapi-quality']) {
        assert.equal(checks[id]?.status, 'na', id);
        assert.equal(checks[id]?.unmeasured, true, id);
        assert.equal(checks[id]?.evidence, `not measured: ${DOCUMENT_URL} ${NOT_MEASURED}`, id);
      }
    });
  }

  it('does not count a cut error body as a document', async () => {
    const report = await cutReport({
      status: 404,
      headers: JSON_TYPE,
      chunks: [documentOf(200 * 1024)],
    });
    assert.deepEqual(report.warnings, []);
    const checks = checksById(report);
    assert.equal(checks['openapi-spec']?.evidence, NO_API);
    assert.equal(checks['openapi-quality']?.unmeasured, undefined);
  });

  it('measures a valid document on one path when the byte cap cuts the other path', async () => {
    const report = await scanRoutes(
      'https://api.example',
      {
        '/': HOME,
        '/openapi.json': { chunks: [documentOf(200 * 1024)] },
        '/.well-known/openapi.json': { chunks: [documentOf(1024)] },
      },
      { maxResponseBytes: 64 * 1024 },
    );
    const checks = checksById(report);
    assert.equal(checks['openapi-spec']?.status, 'pass');
    assert.equal(checks['openapi-spec']?.unmeasured, undefined);
  });

  it('does not take an HTML page for a document, cut or not', async () => {
    const page = `\n <!doctype html><html><body><script>{"openapi":"3.0.3"}</script>${'<p>Not found</p>'.repeat(8000)}</body></html>`;
    for (const cap of [undefined, CAP]) {
      const report = await scanRoutes(
        'https://api.example',
        { '/': HOME, '/openapi.json': { headers: JSON_TYPE, chunks: [page] } },
        cap === undefined ? {} : { maxResponseBytes: cap },
      );
      assert.deepEqual(report.warnings, []);
      const checks = checksById(report);
      assert.equal(checks['openapi-spec']?.evidence, NO_API);
      assert.equal(checks['openapi-spec']?.unmeasured, undefined);
      assert.equal(checks['openapi-quality']?.unmeasured, undefined);
    }
  });

  it('still reports a complete document that is not JSON', async () => {
    const checks = await scanDocument('{"openapi":"3.0.3","paths":{');
    assert.equal(
      checks['openapi-spec']?.evidence,
      `${DOCUMENT_URL} names an OpenAPI version, and the scanner cannot parse it as JSON`,
    );
    assert.equal(checks['openapi-spec']?.unmeasured, undefined);
  });
});
