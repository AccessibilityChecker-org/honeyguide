/**
 * The calls that Honeyguide makes into swagger-parser, one document kind each.
 *
 * The library validates and dereferences a document that a stranger's server
 * returned. These tests hold the summary and the validation problem that the
 * report shows, so a new library version cannot change them unseen.
 */

import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, it } from 'vitest';

import { parseOpenApi } from '../../src/readiness/support.js';
import type { HttpResponse } from '../../src/net/http-client.js';

function response(body: string): HttpResponse {
  return {
    ok: true,
    status: 200,
    body,
    headers: { text: (): string => 'application/json', has: (): boolean => false },
    failure: null,
  } as unknown as HttpResponse;
}

const summarize = (spec: unknown): ReturnType<typeof parseOpenApi> =>
  parseOpenApi(response(JSON.stringify(spec)));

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
  operationCount: 1,
  operationIdPercent: 100,
  duplicateOperationIds: [],
  describedPercent: 100,
  typedErrorPercent: 100,
  scopes: [],
  validationProblem: null,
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
  it('summarises OpenAPI 3.0', async () => {
    assert.deepEqual(await summarize(OPENAPI_30), { ...VALID_SUMMARY, scopes: ['items:read'] });
  });

  it('summarises OpenAPI 3.1', async () => {
    const spec = { ...OPENAPI_30, openapi: '3.1.0', webhooks: {} };
    assert.deepEqual(await summarize(spec), { ...VALID_SUMMARY, scopes: ['items:read'] });
  });

  it('summarises Swagger 2.0, which has no media types to credit', async () => {
    assert.deepEqual(await summarize(SWAGGER_20), { ...VALID_SUMMARY, typedErrorPercent: 0 });
  });
});

describe('an invalid document keeps its summary and names the first problem', () => {
  it('names the missing field of an OpenAPI 3.0 document', async () => {
    const { info: _info, ...spec } = OPENAPI_30;
    assert.deepEqual(await summarize(spec), {
      ...VALID_SUMMARY,
      scopes: ['items:read'],
      validationProblem: "document must have required property 'info'",
    });
  });

  it('names the missing field of an OpenAPI 3.1 document', async () => {
    const { info: _info, ...spec } = { ...OPENAPI_30, openapi: '3.1.0' };
    assert.equal(
      (await summarize(spec))?.validationProblem,
      "document must have required property 'info'",
    );
  });

  it('names the missing field of a Swagger 2.0 document', async () => {
    const { info: _info, ...spec } = SWAGGER_20;
    assert.equal(
      (await summarize(spec))?.validationProblem,
      "document must have required property 'info'",
    );
  });

  it('names the place of a problem below the root', async () => {
    const summary = await summarize(withNotFound({ content: {} }));
    assert.equal(
      summary?.validationProblem,
      "/paths/~1items/get/responses/404 must have required property 'description'",
    );
  });

  it('names a version that the library does not know', async () => {
    const summary = await summarize({ ...OPENAPI_30, openapi: '4.0.0' });
    assert.equal(summary?.operationCount, 1);
    assert.match(summary?.validationProblem ?? '', /^Unsupported OpenAPI version: 4\.0\.0\./);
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
});

describe('a $ref inside the document', () => {
  it('reads the response that a local $ref names', async () => {
    const spec = withNotFound(
      { $ref: '#/components/responses/NotFound' },
      { responses: { NotFound: TYPED_ERROR } },
    );
    assert.deepEqual(await summarize(spec), VALID_SUMMARY);
  });

  it('reads a pointer with an escaped slash and an escaped tilde', async () => {
    const spec = withNotFound(
      { $ref: '#/components/responses/a~1b~0c' },
      { responses: { 'a/b~c': TYPED_ERROR } },
    );
    const summary = await summarize(spec);
    assert.equal(summary?.typedErrorPercent, 100);
  });

  it('reads a pointer with a percent-encoded space', async () => {
    const spec = withNotFound(
      { $ref: '#/components/responses/Not%20Found' },
      { responses: { 'Not Found': TYPED_ERROR } },
    );
    const summary = await summarize(spec);
    assert.equal(summary?.typedErrorPercent, 100);
  });

  it('gives no credit for a $ref to nothing, and names it', async () => {
    const summary = await summarize(
      withNotFound({ $ref: '#/components/responses/Missing' }, { responses: {} }),
    );
    assert.equal(summary?.operationCount, 1);
    assert.equal(summary?.typedErrorPercent, 0);
    assert.equal(
      summary?.validationProblem,
      'Missing $ref pointer "#/components/responses/Missing". Token "Missing" does not exist.',
    );
  });

  it('does not read `__proto__` as a response in the document', async () => {
    const summary = await summarize(
      withNotFound({ $ref: '#/components/responses/__proto__' }, { responses: {} }),
    );
    assert.equal(summary?.typedErrorPercent, 0);
    assert.equal(
      summary?.validationProblem,
      'Missing $ref pointer "#/components/responses/__proto__". Token "__proto__" does not exist.',
    );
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
    });
    assert.equal(hits, 0);
  });
});

describe('a YAML document', () => {
  it('is not read as an OpenAPI document', async () => {
    const yaml = 'openapi: "3.0.3"\ninfo:\n  title: Items\n  version: 1.0.0\npaths: {}\n';
    assert.equal(await parseOpenApi(response(yaml)), null);
  });
});
