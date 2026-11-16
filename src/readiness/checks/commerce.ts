/** Commerce and payment checks. They apply only to a site with commerce, and are `na` otherwise. */

import { isChallengePage } from '../bot-protection.js';
import { defineChecks } from '../types.js';
import type { CheckResult, ScanContext } from '../types.js';
import { hasApiSurface } from '../analysis/api-surface.js';
import { describeUcp, looksLikeCommerce } from '../analysis/commerce.js';
import { isUsefulJsonDocument } from '../analysis/json.js';
import { isCatchAllPage, pageDocument } from '../analysis/pages.js';
import { describeMissing, describeResponse } from '../analysis/responses.js';
import { REQUIRED_FIELDS } from '../required-fields.js';

const OFFER_TYPES = /^(?:Offer|AggregateOffer)$/i;
const PRICING_PAGE_MIN_CHARS = 200;
const CART_RENDERED_MIN_CHARS = 200;
const NO_SHOP = 'the scanner found no sign of a shop on the site, so this check does not apply';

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
  if (pricingIsReal && pageDocument(pricing).text.length >= PRICING_PAGE_MIN_CHARS) {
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

function cartReachable(context: ScanContext): CheckResult {
  if (!looksLikeCommerce(context)) {
    return { status: 'na', evidence: NO_SHOP };
  }
  const { cartPage } = context.resources;
  const cart = cartPage.requestedUrl;
  if (!cartPage.ok) {
    return { status: 'fail', evidence: describeResponse(cartPage) };
  }
  if (isChallengePage(cartPage.body)) {
    return {
      status: 'fail',
      evidence: `${cart} answered with the challenge page of a bot-protection service`,
    };
  }
  if (isCatchAllPage(context, cartPage)) {
    return {
      status: 'fail',
      evidence: `${cart} answered with the page that the site gives for each path, not with a cart`,
    };
  }

  const length = pageDocument(cartPage).text.length;
  if (length >= CART_RENDERED_MIN_CHARS) {
    return { status: 'pass', evidence: `${cart} has ${length} characters of text in its HTML` };
  }
  return {
    status: 'partial',
    evidence: `${cart} answered HTTP ${cartPage.status} with only ${length} characters of text in its HTML`,
  };
}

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

export const commerceChecks = defineChecks([
  {
    id: 'pricing-discoverable',
    name: 'Pricing discoverable',
    category: 'commerce',
    bucket: 'extended',
    weight: 1,
    audiences: ['agentic_commerce'],
    remediation:
      'A machine cannot read your prices from the marketing pages. Publish them at /pricing, or as schema.org Offer data, so that a machine can read the price.',
    run: pricingDiscoverable,
  },
  {
    id: 'cart-reachable',
    name: 'Cart page reachable',
    category: 'commerce',
    bucket: 'extended',
    weight: 2,
    audiences: ['agentic_commerce'],
    remediation:
      '/cart has no content without JavaScript. A shopping agent must read the cart before it pays, so render the cart on the server.',
    run: cartReachable,
  },
  {
    id: 'commerce-protocol',
    name: 'Agent commerce protocol',
    category: 'commerce',
    bucket: 'extended',
    weight: 2,
    audiences: ['agentic_commerce'],
    remediation:
      'Publish a checkout interface for machines: UCP (/.well-known/ucp) or ACP (/.well-known/acp.json). A shopping agent can then buy through the interface and does not have to read your pages.',
    run: commerceProtocol,
  },
]);
