/**
 * Commerce and payments checks: can a shopping agent find the products, load
 * the cart, and pay without scraping? Applicable only on detected commerce
 * surfaces, and `na` otherwise, so a site that sells nothing is never
 * penalised for not speaking a commerce protocol.
 */

import { HtmlDocument } from '../../html/document.js';
import { isChallengePage } from '../bot-protection.js';
import type { CheckDefinition, CheckResult, ScanContext } from '../types.js';
import {
  describeStatus,
  describeUcp,
  hasApiSurface,
  isCatchAllPage,
  isUsefulJsonDocument,
  looksLikeCommerce,
} from '../support.js';

/** A commerce profile has to describe a service before it counts as one. */
const UCP_FIELDS = ['ucp', 'services', 'version', 'capabilities'];
const ACP_FIELDS = ['acp', 'version', 'endpoints', 'capabilities', 'checkout'];

const OFFER_TYPES = /^(?:Offer|AggregateOffer)$/i;
const PRICING_PAGE_MIN_CHARS = 200;
const CART_RENDERED_MIN_CHARS = 200;

function pricingDiscoverable(context: ScanContext): CheckResult {
  if (!hasApiSurface(context) && !looksLikeCommerce(context)) {
    return { status: 'na', evidence: 'no product/API surface detected: check not applicable' };
  }

  const { pricing } = context.resources;
  const pricingIsReal = pricing.ok && !isCatchAllPage(context, pricing);
  if (pricingIsReal && HtmlDocument.parse(pricing.body).text.length >= PRICING_PAGE_MIN_CHARS) {
    return { status: 'pass', evidence: '/pricing page with real content' };
  }
  if ([...context.jsonLd.types].some((type) => OFFER_TYPES.test(type))) {
    return { status: 'pass', evidence: 'Offer structured data on homepage' };
  }
  const linksToPricing = context.document
    .links()
    .some((link) => /pricing/i.test(link.href) || /pricing/i.test(link.text));
  if (linksToPricing) {
    return {
      status: 'partial',
      evidence: 'pricing linked from homepage but not at /pricing and no Offer schema',
    };
  }
  return { status: 'fail', evidence: 'no pricing page or Offer data found' };
}

function cartReachable(context: ScanContext): CheckResult {
  if (!looksLikeCommerce(context)) {
    return { status: 'na', evidence: 'no commerce surface detected: check not applicable' };
  }
  const { cartPage } = context.resources;
  if (!cartPage.ok) {
    return { status: 'fail', evidence: `/cart returned ${describeStatus(cartPage)}` };
  }
  if (isChallengePage(cartPage.body)) {
    return { status: 'fail', evidence: '/cart answers with a bot-challenge page' };
  }
  if (isCatchAllPage(context, cartPage)) {
    return {
      status: 'fail',
      evidence: "/cart returns the site's generic catch-all page, not a cart",
    };
  }

  const length = HtmlDocument.parse(cartPage.body).text.length;
  if (length >= CART_RENDERED_MIN_CHARS) {
    return { status: 'pass', evidence: `/cart renders server-side (${length} chars of content)` };
  }
  return {
    status: 'partial',
    evidence: `/cart returns 200 but only ${length} chars without JavaScript`,
  };
}

function commerceProtocol(context: ScanContext): CheckResult {
  if (!looksLikeCommerce(context)) {
    return { status: 'na', evidence: 'no commerce surface detected: check not applicable' };
  }
  const { ucp, acp } = context.resources;
  if (isUsefulJsonDocument(ucp, UCP_FIELDS)) return { status: 'pass', evidence: describeUcp(ucp) };
  if (isUsefulJsonDocument(acp, ACP_FIELDS)) {
    return { status: 'pass', evidence: 'ACP profile present' };
  }
  return { status: 'fail', evidence: 'commerce site with no UCP/ACP profile' };
}

export const commerceChecks: readonly CheckDefinition[] = [
  {
    id: 'pricing-discoverable',
    name: 'Pricing discoverable',
    category: 'commerce',
    bucket: 'extended',
    weight: 1,
    remediation:
      'Price information is locked inside marketing pages. Put it at /pricing or express it as schema.org Offer data so the cost question has a machine-readable answer.',
    run: pricingDiscoverable,
  },
  {
    id: 'cart-reachable',
    name: 'Cart page reachable',
    category: 'commerce',
    bucket: 'extended',
    weight: 2,
    remediation:
      '/cart does not render without JavaScript. The cart is the one page a shopping agent must be able to read before paying; serve it from the server.',
    run: cartReachable,
  },
  {
    id: 'commerce-protocol',
    name: 'Agent commerce protocol',
    category: 'commerce',
    bucket: 'extended',
    weight: 2,
    remediation:
      'Expose a machine checkout path: UCP (/.well-known/ucp) or ACP (/.well-known/acp.json) so shopping agents can transact instead of scraping.',
    run: commerceProtocol,
  },
];
