import type { GuidanceEntry } from '../../report.js';

export const oauthDiscoveryGuidance: GuidanceEntry = {
  problem: 'An agent cannot find your authorization endpoints without help from a person',
  standards: ['RFC 8414', 'OpenID Connect'],
  meaning:
    'If a person must tell an agent where to authenticate, the agent cannot start without that person. With discovery metadata, a tool finds the endpoints. A developer does not have to read the documentation and write the endpoints into the code.',
  steps: [
    'Publish authorization server metadata (RFC 8414), or an OpenID configuration document.',
    'Publish it at the standard /.well-known path.',
    'Keep the endpoints in the document correct. A wrong endpoint causes more problems than a missing document.',
  ],
  good: {
    label: '/.well-known/oauth-authorization-server',
    lang: 'json',
    code: `{
  "issuer": "https://example.com",
  "authorization_endpoint": "https://example.com/oauth/authorize",
  "token_endpoint": "https://example.com/oauth/token",
  "scopes_supported": ["appointments:read", "appointments:write"]
}`,
  },
  docs: { label: 'RFC 8414', url: 'https://www.rfc-editor.org/rfc/rfc8414' },
};
