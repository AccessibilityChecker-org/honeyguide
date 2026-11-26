import type { CheckDefinition, CheckResult, ScanContext } from '../../types.js';
import { hasApiSurface } from '../../analysis/api-surface.js';
import { isUsefulJsonDocument } from '../../analysis/json.js';
import { describeMissing } from '../../analysis/responses.js';
import { REQUIRED_FIELDS } from '../../required-fields.js';
import { NO_API } from '../shared.js';

function oauthDiscovery(context: ScanContext): CheckResult {
  if (!hasApiSurface(context)) return { status: 'na', evidence: NO_API };
  const { oauthAuthorizationServer, openidConfiguration, oauthProtectedResource } =
    context.resources;
  const found = [
    isUsefulJsonDocument(oauthAuthorizationServer, REQUIRED_FIELDS.oauthAuthorizationServer)
      ? oauthAuthorizationServer.requestedUrl
      : null,
    isUsefulJsonDocument(openidConfiguration, REQUIRED_FIELDS.openidConfiguration)
      ? openidConfiguration.requestedUrl
      : null,
    isUsefulJsonDocument(oauthProtectedResource, REQUIRED_FIELDS.oauthProtectedResource)
      ? oauthProtectedResource.requestedUrl
      : null,
  ].filter((url): url is string => url !== null);

  if (found.length > 0) {
    return { status: 'pass', evidence: `${found.join(', ')} answered with discovery metadata` };
  }
  const tried = [oauthAuthorizationServer, openidConfiguration, oauthProtectedResource]
    .map((response) => describeMissing(response, 'discovery metadata'))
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
