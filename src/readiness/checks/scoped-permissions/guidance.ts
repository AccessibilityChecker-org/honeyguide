import type { GuidanceEntry } from '../../report.js';

export const scopedPermissionsGuidance: GuidanceEntry = {
  problem: 'You do not publish your OAuth scopes, so an agent must ask for all access or for none',
  standards: ['RFC 6749', 'OpenAPI 3.1'],
  meaning:
    'An agent that asks for access must know which scopes it can ask for. If you do not publish the scopes, the agent asks for all access, which your customer should refuse. Or it asks for no access, and then it cannot do its task.',
  steps: [
    'List your scopes in the security scheme of the OpenAPI document and in your discovery document.',
    'Name each scope for the access that it gives, in the form resource:action.',
    'Keep each scope small, so that a customer can grant it without a large risk.',
  ],
  good: {
    label: 'Scopes that a person can understand and grant',
    lang: 'json',
    code: `"scopes": {
  "appointments:read": "See existing appointments",
  "appointments:write": "Book and cancel appointments",
  "billing:read": "See outstanding balances"
}`,
  },
};
