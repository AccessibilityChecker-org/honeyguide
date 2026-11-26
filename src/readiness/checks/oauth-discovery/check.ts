import type { HttpResponse } from '../../../net/http-client.js';
import type { CheckDefinition, CheckResult, ScanContext } from '../../scan-types.js';
import { hasApiSurface } from '../../analysis/api-surface.js';
import { isUsefulJsonDocument } from '../../analysis/json.js';
import { describeMissing } from '../../analysis/responses.js';
import { REQUIRED_FIELDS } from '../../required-fields.js';
import { NO_API } from '../shared.js';

function oauthDiscovery(context: ScanContext): CheckResult {
  if (!hasApiSurface(context)) return { status: 'na', evidence: NO_API };
  const { oauthAuthorizationServer, openidConfiguration, oauthProtectedResource } =
    context.resources;
  const documents: readonly (readonly [HttpResponse, readonly [string, ...string[]]])[] = [
    [oauthAuthorizationServer, REQUIRED_FIELDS.oauthAuthorizationServer],
    [openidConfiguration, REQUIRED_FIELDS.openidConfiguration],
    [oauthProtectedResource, REQUIRED_FIELDS.oauthProtectedResource],
  ];
  const found = documents
    .filter(([response, fields]) => isUsefulJsonDocument(response, fields))
    .map(([response]) => response.requestedUrl);

  if (found.length > 0) {
    return { status: 'pass', evidence: `${found.join(', ')} answered with discovery metadata` };
  }
  const tried = documents
    .map(([response]) => describeMissing(response, 'discovery metadata'))
    .join('; ');
  return {
    status: 'fail',
    evidence: `the scanner found no OAuth or OpenID Connect discovery metadata: ${tried}`,
  };
}

export const oauthDiscoveryCheck: CheckDefinition<'oauth-discovery'> = {
  id: 'oauth-discovery',
  name: 'OAuth / OIDC discovery',
  category: 'protocols',
  bucket: 'extended',
  weight: 2,
  audiences: ['api_tool_readiness'],
  remediation:
    'A client cannot find your authorization metadata. Publish authorization server metadata (RFC 8414) or an openid-configuration document. Without it, a client gets a status 401 and must guess the endpoints.',
  run: oauthDiscovery,
};
