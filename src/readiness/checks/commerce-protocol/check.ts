import type { CheckDefinition, CheckResult, ScanContext } from '../../scan-types.js';
import { describeUcp, looksLikeCommerce } from '../../analysis/commerce.js';
import { isUsefulJsonDocument } from '../../analysis/json.js';
import { describeMissing } from '../../analysis/responses.js';
import { REQUIRED_FIELDS } from '../../required-fields.js';
import { NO_SHOP } from '../shared.js';

function commerceProtocol(context: ScanContext): CheckResult {
  if (!looksLikeCommerce(context)) {
    return { status: 'na', evidence: NO_SHOP };
  }
  const { ucp, acp } = context.resources;
  if (isUsefulJsonDocument(ucp, REQUIRED_FIELDS.ucp)) {
    return { status: 'pass', evidence: describeUcp(ucp) };
  }
  if (isUsefulJsonDocument(acp, REQUIRED_FIELDS.acp)) {
    return { status: 'pass', evidence: `${acp.requestedUrl} answered with an ACP profile` };
  }
  return {
    status: 'fail',
    evidence: `the site is a shop with no commerce profile: ${describeMissing(ucp, 'a UCP profile')}, and ${describeMissing(acp, 'an ACP profile')}`,
  };
}

export const commerceProtocolCheck: CheckDefinition<'commerce-protocol'> = {
  id: 'commerce-protocol',
  name: 'Agent commerce protocol',
  category: 'commerce',
  bucket: 'extended',
  weight: 2,
  audiences: ['agentic_commerce'],
  remediation:
    'Publish a checkout interface for machines: UCP (/.well-known/ucp) or ACP (/.well-known/acp.json). A shopping agent can then buy through the interface and does not have to read your pages.',
  run: commerceProtocol,
};
