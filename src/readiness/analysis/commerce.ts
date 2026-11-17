import type { HttpResponse } from '../../net/http-client.js';
import { asRecord, asString, parseJsonObject, recordKeys, recordValues } from '../../validate.js';
import type { ScanContext } from '../types.js';
import { REQUIRED_FIELDS } from '../required-fields.js';
import { isUsefulJsonDocument } from './json.js';

const PURCHASE_PATHS: ReadonlySet<string> = new Set(['/cart', '/checkout']);

const ADD_TO_CART = /add to (?:cart|bag)/i;

const PURCHASE_INTENT = /\b(?:add to cart|buy now|shop now)\b/i;

/**
 * Does this site sell something? A purchase path must be at the root of the site: a link to
 * `/payments/checkout` is a marketing page.
 */
export function looksLikeCommerce(context: ScanContext): boolean {
  const { resources } = context;
  if (
    isUsefulJsonDocument(resources.ucp, REQUIRED_FIELDS.ucp) ||
    isUsefulJsonDocument(resources.acp, REQUIRED_FIELDS.acp)
  ) {
    return true;
  }

  const types = [...context.jsonLd.types];
  if (types.some((type) => /^OnlineStore$/i.test(type))) return true;

  if (ADD_TO_CART.test(context.text) || hasRootPurchaseLink(context)) return true;

  // Product and Offer markup alone is common on SaaS sites, so it also needs a purchase path.
  const hasProduct = types.some((type) => /^(?:Product|AggregateOffer)$/i.test(type));
  const hasOffer = types.some((type) => /^Offer$/i.test(type));
  return hasProduct && hasOffer && PURCHASE_INTENT.test(context.text);
}

function hasRootPurchaseLink(context: ScanContext): boolean {
  return context.document.links().some((link) => {
    try {
      const url = new URL(link.href, `${context.finalOrigin}/`);
      return PURCHASE_PATHS.has(url.pathname.replace(/\/+$/, '').toLowerCase());
    } catch {
      return false;
    }
  });
}

export function describeUcp(response: HttpResponse): string {
  const profile = parseJsonObject(response.body);
  if (profile === null) {
    return `${response.requestedUrl} answered with a UCP profile that is not valid JSON`;
  }
  const version =
    asString(asRecord(profile['ucp'])?.['version']) ?? asString(profile['version']) ?? '?';
  const capabilities: string[] = [];
  for (const service of recordValues(profile['services'])) {
    capabilities.push(...recordKeys(asRecord(service)?.['capabilities']));
  }
  const listed =
    capabilities.length === 0 ? '' : `, capabilities: ${capabilities.slice(0, 4).join(', ')}`;
  return `${response.requestedUrl} answered with a UCP profile (version ${version}${listed})`;
}
