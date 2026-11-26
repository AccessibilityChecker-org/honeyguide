import { isChallengePage } from '../../bot-protection.js';
import type { CheckDefinition, CheckResult, ScanContext } from '../../scan-types.js';
import { looksLikeCommerce } from '../../analysis/commerce.js';
import { isCatchAllPage, pageDocument } from '../../analysis/pages.js';
import { describeResponse } from '../../analysis/responses.js';
import { CONTENT_PAGE_MIN_CHARS } from '../../limits.js';
import { NO_SHOP } from '../shared.js';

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
  if (length >= CONTENT_PAGE_MIN_CHARS) {
    return { status: 'pass', evidence: `${cart} has ${length} characters of text in its HTML` };
  }
  return {
    status: 'partial',
    evidence: `${cart} answered HTTP ${cartPage.status} with only ${length} characters of text in its HTML`,
  };
}

export const cartReachableCheck: CheckDefinition<'cart-reachable'> = {
  id: 'cart-reachable',
  name: 'Cart page reachable',
  category: 'commerce',
  bucket: 'extended',
  weight: 2,
  audiences: ['agentic_commerce'],
  remediation:
    '/cart has no content without JavaScript. A shopping agent must read the cart before it pays, so render the cart on the server.',
  run: cartReachable,
};
