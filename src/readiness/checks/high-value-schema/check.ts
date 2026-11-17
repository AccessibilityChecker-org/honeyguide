import type { CheckDefinition, CheckResult, ScanContext } from '../../scan-types.js';

const HIGH_VALUE_TYPES =
  /^(?:Product|Offer|AggregateOffer|FAQPage|Article|NewsArticle|BlogPosting|BreadcrumbList|HowTo|Event|Recipe|SoftwareApplication|Service)$/i;

function highValueSchema(context: ScanContext): CheckResult {
  const hits = [...context.jsonLd.types].filter((type) => HIGH_VALUE_TYPES.test(type));
  if (hits.length > 0) {
    return {
      status: 'pass',
      evidence: `${context.page.url} has JSON-LD of the types ${hits.slice(0, 5).join(', ')}`,
    };
  }
  if (context.jsonLd.blocks > 0) {
    return {
      status: 'fail',
      evidence: `${context.page.url} has JSON-LD, and no type in it describes a product, an article or another main entity`,
    };
  }
  return { status: 'fail', evidence: `${context.page.url} has no JSON-LD block in its HTML` };
}

export const highValueSchemaCheck: CheckDefinition<'high-value-schema'> = {
  id: 'high-value-schema',
  name: 'High-value schema types',
  category: 'machine-content',
  bucket: 'extended',
  weight: 2,
  audiences: ['ai_search_visibility'],
  remediation:
    'Add markup for your main entities. Use Product and Offer for a shop, and Article and Author for content. Use FAQPage for support, and BreadcrumbList for navigation.',
  run: highValueSchema,
};
