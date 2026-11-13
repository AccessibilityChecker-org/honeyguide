import type { ResourceKey } from './types.js';

const MCP_FIELDS = ['servers', 'remotes', 'url', 'endpoint', 'name'] as const;

/**
 * The fields that make each well-known JSON document usable, keyed by resource.
 *
 * A generic route answering `200 {}` everywhere would otherwise earn every
 * discovery finding and every emerging point at once. A document counts only
 * when it carries at least one of the fields that a client actually reads.
 *
 * Every check that reads a document uses this one list, so two checks never
 * disagree about the same document.
 */
export const REQUIRED_FIELDS = {
  mcpJson: MCP_FIELDS,
  mcpCard: MCP_FIELDS,
  a2aCard: ['name', 'url', 'endpoint', 'capabilities', 'skills'],
  agentsJson: ['flows', 'actions', 'openapi', 'sources', 'name'],
  apiCatalog: ['linkset', 'apis', 'links'],
  ucp: ['ucp', 'services', 'version', 'capabilities'],
  acp: ['acp', 'version', 'endpoints', 'capabilities', 'checkout'],
  botAuth: ['keys'],
  skills: ['skills', 'items', 'entries'],
  webmcp: ['tools', 'name', 'version', 'endpoint'],
  // RFC 8414: `resource` belongs to protected resource metadata, not here.
  oauthAuthorizationServer: ['issuer', 'authorization_endpoint', 'token_endpoint'],
  openidConfiguration: ['issuer', 'authorization_endpoint', 'jwks_uri'],
  // RFC 9728 makes `resource` the one required member. A document with only
  // `authorization_servers` or `scopes_supported` does not name a resource.
  oauthProtectedResource: ['resource'],
  x402: ['accepts', 'version', 'price', 'payTo', 'network'],
} as const satisfies Partial<Record<ResourceKey, readonly string[]>>;
