/** Canned documents shared by the readiness tests. */

import type { Routes } from './readiness.js';

const UCP_JSON = JSON.stringify({
  ucp: { version: '2026-04-08' },
  services: {
    'dev.ucp.shopping': {
      capabilities: {
        'dev.ucp.shopping.catalog.search': {},
        'dev.ucp.shopping.catalog.lookup': {},
      },
    },
  },
});

const JWKS = JSON.stringify({ keys: [{ kty: 'OKP', crv: 'Ed25519', x: 'abc' }] });

const ROBOTS_GOOD = [
  'User-agent: GPTBot',
  'Disallow:',
  'User-agent: PerplexityBot',
  'Allow: /',
  'User-agent: *',
  'Allow: /',
  'Sitemap: https://store.example/sitemap.xml',
  'Content-Signal: search=yes, ai-train=no',
  '',
].join('\n');

export const OPENAPI_GOOD = JSON.stringify({
  openapi: '3.1.0',
  // A well-built store publishes a valid document: the validator requires `info`, and a description
  // on each response.
  info: { title: 'Store API', version: '1.0.0' },
  paths: {
    '/products': {
      get: {
        operationId: 'listProducts',
        description: 'List products in the catalog with paging.',
        responses: {
          200: { description: 'The product page' },
          400: {
            description: 'bad request',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
          },
        },
      },
      post: {
        operationId: 'createOrder',
        description: 'Create an order from a cart payload.',
        responses: {
          201: { description: 'The created order' },
          422: {
            description: 'validation error',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
          },
        },
      },
    },
  },
  components: {
    schemas: { Error: { type: 'object', properties: { code: { type: 'string' } } } },
    securitySchemes: {
      oauth: {
        type: 'oauth2',
        flows: {
          clientCredentials: {
            tokenUrl: 'https://store.example/oauth/token',
            scopes: { 'orders:write': 'Create orders', 'catalog:read': 'Read catalog' },
          },
        },
      },
    },
  },
});

const TRUST_PAGE = `<html><body><main><h1>About us</h1><p>${'We make durable hiking gear with honest materials. '.repeat(15)}</p></main></body></html>`;

const JSON_LD = JSON.stringify({
  '@context': 'https://schema.org',
  '@graph': [
    {
      '@type': 'Organization',
      name: 'Example',
      contactPoint: {
        '@type': 'ContactPoint',
        email: 'hi@store.example',
        contactType: 'customer service',
      },
      address: { '@type': 'PostalAddress', addressCountry: 'US' },
      sameAs: ['https://example.social/store'],
    },
    { '@type': 'WebSite', name: 'Example Store' },
    { '@type': 'Product', name: 'Boot', offers: { '@type': 'Offer', price: 9 } },
  ],
});

export const RICH_HOME = `<html lang="en"><head>
<title>Example Store: hiking gear that lasts</title>
<meta name="description" content="Sustainably made hiking boots, packs, and layers, shipped worldwide.">
<link rel="canonical" href="https://store.example/">
<meta property="og:image" content="https://store.example/og.jpg">
<meta property="og:type" content="website">
<meta property="og:updated_time" content="2026-08-20T00:00:00Z">
<script type="application/ld+json">${JSON_LD}</script>
</head><body>
<header><nav><a href="/boots">Hiking boots</a> <a href="/packs">Backpacks</a></nav></header>
<main><h1>Hiking gear that lasts</h1><h2>Bestsellers</h2>
<p>${'Sustainably made gear for every trail. '.repeat(20)}</p>
<img src="a.jpg" alt="Trail boot"><img src="b.jpg" alt="Day pack">
<button>Add to cart</button></main>
<footer>&copy; Example</footer></body></html>`;

const SECURE_HEADERS = {
  'content-type': 'text/html',
  'strict-transport-security': 'max-age=63072000',
  'content-security-policy': "default-src 'self'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'strict-origin',
};

export const GOOD_ROUTES: Routes = {
  '/': { headers: SECURE_HEADERS, chunks: [RICH_HOME] },
  '/#md': {
    headers: { 'content-type': 'text/markdown', vary: 'Accept' },
    chunks: ['# Example Store'],
  },
  '/robots.txt': { chunks: [ROBOTS_GOOD] },
  '/sitemap.xml': {
    headers: { 'content-type': 'application/xml' },
    chunks: [
      '<?xml version="1.0" encoding="UTF-8"?>\n' +
        '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">' +
        ['/about', '/docs', '/shipping']
          .map((path) => `<url><loc>https://store.example${path}</loc></url>`)
          .join('') +
        '</urlset>',
    ],
  },
  '/llms.txt': {
    chunks: [
      '# Example Store\n\nWelcome agents. We sell hiking gear.\n\n- [Product API reference](https://store.example/docs)\n- [Shipping policy](https://store.example/shipping)\n',
    ],
  },
  '/llms-full.txt': { chunks: ['# Everything about Example Store, at length.'] },
  '/AGENTS.md': { chunks: ['# For agents\nUse the API for orders; be gentle with rate limits.'] },
  // The llms.txt links point here, and the check requires them to lead to
  // readable content, so these carry real copy rather than one line.
  '/docs': {
    headers: { 'content-type': 'text/markdown' },
    chunks: [
      `# Product API\n\n${'Endpoints, authentication and paging, described for agents. '.repeat(8)}`,
    ],
  },
  '/shipping': {
    headers: { 'content-type': 'text/markdown' },
    chunks: [`# Shipping\n\n${'We ship worldwide within three working days, tracked. '.repeat(8)}`],
  },
  '/openapi.json': { chunks: [OPENAPI_GOOD] },
  '/api/*': {
    status: 404,
    headers: { 'content-type': 'application/json' },
    chunks: [
      JSON.stringify({
        error: 'not_found',
        message: 'No such endpoint',
        hint: 'See /openapi.json',
      }),
    ],
  },
  '/.well-known/oauth-authorization-server': {
    chunks: [
      JSON.stringify({ issuer: 'https://store.example', scopes_supported: ['orders:write'] }),
    ],
  },
  '/.well-known/ucp': { chunks: [UCP_JSON] },
  '/.well-known/http-message-signatures-directory': {
    headers: { 'content-type': 'application/http-message-signatures-directory+json' },
    chunks: [JWKS],
  },
  '/.well-known/mcp.json': {
    chunks: [JSON.stringify({ servers: [{ url: 'https://mcp.store.example' }] })],
  },
  '/about': { chunks: [TRUST_PAGE] },
  '/contact': { chunks: [TRUST_PAGE] },
  '/privacy-policy': { chunks: [TRUST_PAGE] },
  '/pricing': { chunks: [TRUST_PAGE] },
  '/boots': { headers: { 'content-type': 'text/html' }, chunks: [TRUST_PAGE] },
  '/packs': { headers: { 'content-type': 'text/html' }, chunks: [TRUST_PAGE] },
  '/cart': { headers: { 'content-type': 'text/html' }, chunks: [TRUST_PAGE] },
};

export const MINIMAL_HOME =
  '<!doctype html><html lang="en"><head><title>Site</title></head><body><main><h1>Site</h1><p>Hello.</p></main></body></html>';

export const APP_SHELL =
  '<html><head></head><body><div id="root"></div><script src="app.js"></script></body></html>';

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
