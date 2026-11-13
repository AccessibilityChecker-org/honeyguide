import type { ResourceKey } from './types.js';

const MCP_FIELDS = ['servers', 'remotes', 'url', 'endpoint', 'name'] as const;

/**
 * The fields that make each well-known JSON document usable, keyed by resource.
 * A document counts only with at least one of them, so a catch-all route that
 * answers `200 {}` earns no finding.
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
