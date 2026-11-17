import type { CheckDefinition, CheckResult, ScanContext } from '../../scan-types.js';
import { hasApiSurface } from '../../analysis/api-surface.js';
import { scopesFromDiscovery } from '../../analysis/openapi.js';
import { NO_API } from '../shared.js';

function scopedPermissions(context: ScanContext): CheckResult {
  if (!hasApiSurface(context)) return { status: 'na', evidence: NO_API };
  const { oauthProtectedResource, oauthAuthorizationServer, openidConfiguration } =
    context.resources;
  const scopes = new Set<string>([
    ...(context.openapi?.scopes ?? []),
    ...scopesFromDiscovery(oauthProtectedResource),
    ...scopesFromDiscovery(oauthAuthorizationServer),
    ...scopesFromDiscovery(openidConfiguration),
  ]);

  if (scopes.size > 0) {
    return {
      status: 'pass',
      evidence: `the OpenAPI document or the discovery metadata of ${context.finalOrigin} names ${scopes.size} OAuth scope(s): ${[...scopes].slice(0, 5).join(', ')}`,
    };
  }
  return {
    status: 'fail',
    evidence: `the scanner found no OAuth scope in the OpenAPI document or in the discovery metadata of ${context.finalOrigin}`,
  };
}

export const scopedPermissionsCheck: CheckDefinition<'scoped-permissions'> = {
  id: 'scoped-permissions',
  name: 'Scoped permissions declared',
  category: 'protocols',
  bucket: 'extended',
  weight: 2,
  audiences: ['api_tool_readiness'],
  remediation:
    'A machine cannot read your OAuth scopes. List them in the security schemes of the OpenAPI document, or as scopes_supported in your discovery metadata. The text of the documentation does not count.',
  run: scopedPermissions,
};
