/**
 * The fields that make each well-known JSON document count as published.
 *
 * Several checks read the same document. Each case below serves a document
 * that carries one field only, and asserts that every check which reads the
 * document gives the same answer. A document without any of the fields must
 * count nowhere.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import { REQUIRED_FIELDS } from '../../src/readiness/required-fields.js';
import { RESOURCE_PATHS, type ReadinessReport } from '../../src/readiness/types.js';
import { checksById, scanRoutes } from '../support/readiness.js';

/** A value that every field accepts as present. `payment` also feeds the AP2 signal. */
const FIELD_VALUE = ['payments'];

const PLAIN_HOME = `<html lang="en"><head><title>Acme Bakery</title>
  <meta name="description" content="Sourdough since 1998."></head>
  <body><main><h1>Acme Bakery</h1><p>${'We bake bread every morning. '.repeat(30)}</p>
  <a href="/menu">Menu</a><a href="/visit">Visit</a></main></body></html>`;

/** The same page with a link to API docs, so the API checks apply. */
const API_HOME = PLAIN_HOME.replace('</main>', '<a href="/docs/api">API</a></main>');

/** One place in the report where a document can count. */
type Place =
  | { readonly passes: string; readonly evidence?: string }
  | { readonly applies: string }
  | { readonly signal: string };

interface DocumentCase {
  readonly name: string;
  readonly path: string;
  readonly home: string;
  readonly fields: readonly string[];
  readonly places: readonly Place[];
}

const OAUTH_SURFACE: Place = { applies: 'oauth-discovery' };
const COMMERCE_SURFACE: Place = { applies: 'commerce-protocol' };

const DOCUMENTS: readonly DocumentCase[] = [
  {
    name: 'MCP manifest',
    path: '/.well-known/mcp.json',
    home: PLAIN_HOME,
    fields: ['servers', 'remotes', 'url', 'endpoint', 'name'],
    places: [{ passes: 'mcp-discovery', evidence: 'mcp.json' }],
  },
  {
    name: 'MCP server card',
    path: '/.well-known/mcp/server-card.json',
    home: PLAIN_HOME,
    fields: ['servers', 'remotes', 'url', 'endpoint', 'name'],
    places: [{ passes: 'mcp-discovery', evidence: 'server card' }],
  },
  {
    name: 'A2A agent card',
    path: '/.well-known/agent-card.json',
    home: PLAIN_HOME,
    fields: ['name', 'url', 'endpoint', 'capabilities', 'skills'],
    places: [{ passes: 'a2a-agent-card' }, { signal: 'ap2-payments' }],
  },
  {
    name: 'agents.json',
    path: '/.well-known/agents.json',
    home: PLAIN_HOME,
    fields: ['flows', 'actions', 'openapi', 'sources', 'name'],
    places: [{ passes: 'agents-json' }],
  },
  {
    name: 'API catalog',
    path: '/.well-known/api-catalog',
    home: PLAIN_HOME,
    fields: ['linkset', 'apis', 'links'],
    places: [OAUTH_SURFACE, { signal: 'api-catalog' }],
  },
  {
    name: 'UCP profile',
    path: '/.well-known/ucp',
    home: PLAIN_HOME,
    fields: ['ucp', 'services', 'version', 'capabilities'],
    places: [COMMERCE_SURFACE, { passes: 'commerce-protocol', evidence: 'UCP' }],
  },
  {
    name: 'ACP profile',
    path: '/.well-known/acp.json',
    home: PLAIN_HOME,
    fields: ['acp', 'version', 'endpoints', 'capabilities', 'checkout'],
    places: [COMMERCE_SURFACE, { passes: 'commerce-protocol', evidence: 'ACP' }],
  },
  {
    name: 'Web Bot Auth key directory',
    path: '/.well-known/http-message-signatures-directory',
    home: PLAIN_HOME,
    fields: ['keys'],
    places: [{ signal: 'web-bot-auth' }],
  },
  {
    name: 'Agent Skills index',
    path: '/.well-known/skills/index.json',
    home: PLAIN_HOME,
    fields: ['skills', 'items', 'entries'],
    places: [{ signal: 'agent-skills' }],
  },
  {
    name: 'WebMCP manifest',
    path: '/.well-known/webmcp.json',
    home: PLAIN_HOME,
    fields: ['tools', 'name', 'version', 'endpoint'],
    places: [{ signal: 'webmcp' }],
  },
  {
    name: 'x402 descriptor',
    path: '/.well-known/x402',
    home: PLAIN_HOME,
    fields: ['accepts', 'version', 'price', 'payTo', 'network'],
    places: [{ signal: 'x402-payments' }],
  },
  {
    name: 'OAuth authorization server metadata',
    path: '/.well-known/oauth-authorization-server',
    home: PLAIN_HOME,
    fields: ['issuer', 'authorization_endpoint', 'token_endpoint'],
    places: [OAUTH_SURFACE, { passes: 'oauth-discovery', evidence: 'oauth-authorization-server' }],
  },
  {
    name: 'OpenID configuration',
    path: '/.well-known/openid-configuration',
    home: API_HOME,
    fields: ['issuer', 'authorization_endpoint', 'jwks_uri'],
    places: [{ passes: 'oauth-discovery', evidence: 'openid-configuration' }],
  },
  {
    // RFC 9728 makes `resource` the one required member.
    name: 'OAuth protected resource metadata',
    path: '/.well-known/oauth-protected-resource',
    home: PLAIN_HOME,
    fields: ['resource'],
    places: [
      OAUTH_SURFACE,
      { passes: 'oauth-discovery', evidence: 'oauth-protected-resource' },
      { signal: 'oauth-protected-resource' },
    ],
  },
];

const scanWith = async (
  home: string,
  path: string,
  document: Record<string, unknown>,
): Promise<ReadinessReport> =>
  scanRoutes(
    'https://bakery.example',
    {
      '/': { headers: { 'content-type': 'text/html' }, chunks: [home] },
      [path]: {
        headers: { 'content-type': 'application/json' },
        chunks: [JSON.stringify(document)],
      },
    },
    { uaProbes: false },
  );

const describePlace = (place: Place): string => {
  if ('signal' in place) return `emerging signal ${place.signal}`;
  if ('applies' in place) return `${place.applies} applies`;
  return `${place.passes} passes`;
};

const holds = (report: ReadinessReport, place: Place): boolean => {
  if ('signal' in place) {
    return report.buckets.emerging.signals.some((signal) => signal.id === place.signal);
  }
  const checks = checksById(report);
  if ('applies' in place) return checks[place.applies]?.status !== 'na';
  const check = checks[place.passes];
  if (check?.status !== 'pass') return false;
  return place.evidence === undefined || check.evidence.includes(place.evidence);
};

/** The places in the report that counted the document, as readable labels. */
const countedIn = (report: ReadinessReport, places: readonly Place[]): string[] =>
  places.filter((place) => holds(report, place)).map(describePlace);

describe('required fields: the cases cover the whole table', () => {
  // The cases spell out each list again to pin the specification. This test
  // makes sure that a field added to the table also gets a case.
  it('has one case for each document in the table, with the same fields', () => {
    const covered = Object.fromEntries(
      DOCUMENTS.map((document) => [document.path, [...document.fields].sort()]),
    );
    const expected = Object.fromEntries(
      Object.entries(REQUIRED_FIELDS).map(([key, fields]) => [
        RESOURCE_PATHS[key as keyof typeof REQUIRED_FIELDS],
        [...fields].sort(),
      ]),
    );
    assert.deepEqual(covered, expected);
  });
});

describe('required fields: one field is enough, in every check that reads the document', () => {
  for (const document of DOCUMENTS) {
    for (const field of document.fields) {
      it(`${document.name} with only \`${field}\``, async () => {
        const report = await scanWith(document.home, document.path, { [field]: FIELD_VALUE });
        assert.deepEqual(countedIn(report, document.places), document.places.map(describePlace));
      });
    }
  }
});

describe('required fields: a document without them counts nowhere', () => {
  for (const document of DOCUMENTS) {
    it(`${document.name} with only an unknown field`, async () => {
      const report = await scanWith(document.home, document.path, { unknown: FIELD_VALUE });
      assert.deepEqual(countedIn(report, document.places), []);
    });
  }
});

describe('required fields: OAuth metadata follows RFC 9728 and RFC 8414', () => {
  const protectedResource = DOCUMENTS.find((document) => document.fields.includes('resource'));
  if (protectedResource === undefined) throw new Error('no protected resource case');

  for (const field of ['authorization_servers', 'scopes_supported']) {
    it(`does not count protected resource metadata without \`resource\` (only \`${field}\`)`, async () => {
      const report = await scanWith(PLAIN_HOME, protectedResource.path, {
        [field]: ['https://auth.bakery.example'],
      });
      assert.deepEqual(countedIn(report, protectedResource.places), []);
    });
  }

  it('does not count `resource` as authorization server metadata', async () => {
    // `resource` is a protected resource member. An authorization server
    // document that carries only that field describes no server.
    const report = await scanWith(API_HOME, '/.well-known/oauth-authorization-server', {
      resource: 'https://bakery.example',
    });
    const check = checksById(report)['oauth-discovery'];
    assert.equal(check?.status, 'fail', check?.evidence);
  });
});
