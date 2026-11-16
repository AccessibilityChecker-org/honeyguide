/** The OpenAPI documents that the tests of `openapi-spec` serve. */

export const SWAGGER_2 = JSON.stringify({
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

export const YAML_SPEC = [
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
export const LARGE_SPEC = JSON.stringify({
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
