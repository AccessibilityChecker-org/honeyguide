import type { CheckDefinition, CheckResult, ScanContext } from '../../scan-types.js';
import { hasApiSurface } from '../../analysis/api-surface.js';
import { looksLikeCommerce } from '../../analysis/commerce.js';
import { isCatchAllPage, pageDocument } from '../../analysis/pages.js';
import { describeMissing } from '../../analysis/responses.js';
import { CONTENT_PAGE_MIN_CHARS } from '../../limits.js';

const OFFER_TYPES = /^(?:Offer|AggregateOffer)$/i;

function pricingDiscoverable(context: ScanContext): CheckResult {
  if (!hasApiSurface(context) && !looksLikeCommerce(context)) {
    return {
      status: 'na',
      evidence:
        'the scanner found no sign of a shop or an API on the site, so this check does not apply',
    };
  }

  const { pricing } = context.resources;
  const url = context.page.url;
  const pricingIsReal = pricing.ok && !isCatchAllPage(context, pricing);
  if (pricingIsReal && pageDocument(pricing).text.length >= CONTENT_PAGE_MIN_CHARS) {
    return {
      status: 'pass',
      evidence: `${pricing.requestedUrl} answered with a page that has content of its own`,
    };
  }
  if ([...context.jsonLd.types].some((type) => OFFER_TYPES.test(type))) {
    return { status: 'pass', evidence: `${url} has Offer data in its JSON-LD` };
  }
  const linksToPricing = context.document
    .links()
    .some((link) => /pricing/i.test(link.href) || /pricing/i.test(link.text));
  if (linksToPricing) {
    return {
      status: 'partial',
      evidence: `${url} links to a pricing page and has no Offer data. ${describeMissing(pricing, 'a pricing page of its own')}.`,
    };
  }
  return {
    status: 'fail',
    evidence: `${describeMissing(pricing, 'a pricing page of its own')}, and ${url} has no Offer data and no link to a pricing page`,
  };
}

export const pricingDiscoverableCheck: CheckDefinition<'pricing-discoverable'> = {
  id: 'pricing-discoverable',
  name: 'Pricing discoverable',
  category: 'commerce',
  bucket: 'extended',
  weight: 1,
  audiences: ['agentic_commerce'],
  remediation:
    'A machine cannot read your prices from the marketing pages. Publish them at /pricing, or as schema.org Offer data, so that a machine can read the price.',
  run: pricingDiscoverable,
};
