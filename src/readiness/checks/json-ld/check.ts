import type { CheckDefinition, CheckResult, ScanContext } from '../../scan-types.js';
import { isOrganizationType } from '../../organization-types.js';

function jsonLd(context: ScanContext): CheckResult {
  const { blocks, types, invalid } = context.jsonLd;
  const url = context.page.url;
  if (blocks === 0) return { status: 'fail', evidence: `${url} has no JSON-LD block in its HTML` };

  const listed = [...types];
  const hasIdentityType = listed.some(
    (type) => isOrganizationType(type) || type.toLowerCase() === 'website',
  );
  if (hasIdentityType && invalid === 0) {
    return {
      status: 'pass',
      evidence: `${url} has ${blocks} JSON-LD block(s) with the types ${listed.slice(0, 6).join(', ')}`,
    };
  }
  const unparseable = invalid === 0 ? '' : `, and ${invalid} of them are not valid JSON`;
  const missingType = hasIdentityType ? '' : ' No type is Organization or WebSite.';
  const typeList = listed.slice(0, 5).join(', ') || 'none';
  return {
    status: 'partial',
    evidence: `${url} has ${blocks} JSON-LD block(s)${unparseable}. Types: ${typeList}.${missingType}`,
  };
}

export const jsonLdCheck: CheckDefinition<'json-ld'> = {
  id: 'json-ld',
  name: 'JSON-LD structured data',
  category: 'machine-content',
  bucket: 'extended',
  weight: 3,
  audiences: ['ai_search_visibility'],
  remediation:
    'Add JSON-LD with the Organization and WebSite types to each page. Add the Product, Article or FAQPage type where it applies. Of the signals that a machine can read, JSON-LD has the most effect on AI search.',
  run: jsonLd,
};
