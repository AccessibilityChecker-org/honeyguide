import { HtmlDocument } from '../../html/document.js';
import type { HtmlElement } from '../../html/document.js';
import type { HttpResponse } from '../../net/http-client.js';
import type { ScanContext } from '../types.js';
import { PAGE_TEXT_SAMPLE_CHARS } from '../limits.js';

/** Normalised page text, to tell one page from another. */
export function normalisedText(response: HttpResponse): string {
  return pageDocument(response).mainText.slice(0, PAGE_TEXT_SAMPLE_CHARS);
}

const parsedPages = new WeakMap<HttpResponse, HtmlDocument>();

/** The parsed body of a response, parsed on the first call only. */
export function pageDocument(response: HttpResponse): HtmlDocument {
  let document = parsedPages.get(response);
  if (document === undefined) {
    document = HtmlDocument.parse(response.body);
    parsedPages.set(response, document);
  }
  return document;
}

export function okDocument(response: HttpResponse): HtmlDocument {
  return response.ok ? pageDocument(response) : HtmlDocument.parse('');
}

/** Is this 200 the catch-all page of the site: the response to a path that does not exist? */
export function isCatchAllPage(context: ScanContext, response: HttpResponse): boolean {
  if (!response.ok) return false;
  const body = normalisedText(response);
  for (const missing of [context.notFound, context.typedNotFound]) {
    if (missing.ok && body === normalisedText(missing)) return true;
  }
  return body === normalisedText(context.originHome);
}

/**
 * The least `mainText` that a trust page needs. A shared menu makes all pages look alike, and a
 * real contact page has a few hundred characters of address, hours and email.
 */
export const TRUST_PAGE_MIN_CHARS = 200;

/** The elements with an attribute, except those inside a code-sample container. */
export function elementsWithAttribute(
  document: HtmlDocument,
  attribute: string,
  excludeCodeSamples: ReadonlySet<string>,
): HtmlElement[] {
  const found: HtmlElement[] = [];
  for (const element of document.allElements()) {
    if (!element.hasAttr(attribute)) continue;
    if (element.isWithin(excludeCodeSamples)) continue;
    found.push(element);
  }
  return found;
}
