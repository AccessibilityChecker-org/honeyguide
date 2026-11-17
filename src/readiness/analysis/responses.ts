import type { HttpResponse } from '../../net/http-client.js';

const MAX_LEADING_COMMENTS = 8;

/** Does this body open as an HTML document? Skips a BOM, leading comments and whitespace first. */
function opensAsHtml(body: string): boolean {
  let at = body.charCodeAt(0) === 0xfeff ? 1 : 0;
  for (let skipped = 0; skipped <= MAX_LEADING_COMMENTS; skipped += 1) {
    while (at < body.length && WHITESPACE_CHAR.test(body.charAt(at))) at += 1;
    if (!body.startsWith('<!--', at)) break;
    const close = body.indexOf('-->', at + 4);
    // A comment without an end at the top of a document is not text.
    if (close === -1) return true;
    at = close + 3;
  }
  const head = body.slice(at, at + 16).toLowerCase();
  return /^<!doctype\s/.test(head) || /^<html[\s>]/.test(head) || head === '<html';
}

const WHITESPACE_CHAR = /\s/;

/** A text document, not an app shell: a single-page app answers each path with its HTML. */
export function looksLikeText(response: HttpResponse): boolean {
  if (response.body.length === 0) return false;
  if (opensAsHtml(response.body)) return false;

  // The declared type decides only when the body opens with markup: a server can label markdown as
  // text/html.
  const declared = response.headers.text('content-type').toLowerCase();
  const isMarkup = response.body.trimStart().startsWith('<');
  return !(isMarkup && (declared.includes('html') || declared.includes('xml')));
}

/** The outcome of a response for the evidence. A status of 0 means that no HTTP response came. */
export function describeStatus(response: HttpResponse): string {
  if (response.status !== 0) return `HTTP ${response.status}`;
  const failure = response.failure;
  if (failure === null) return 'no response';
  return failure.kind === 'timeout' ? 'no response: timed out' : `no response: ${failure.kind}`;
}

/** What a request got, as the end of a sentence: "answered HTTP 404" or "gave no response (timeout)". */
export function describeAnswer(response: HttpResponse): string {
  if (response.status !== 0) return `answered HTTP ${response.status}`;
  const kind = response.failure?.kind;
  return kind === undefined ? 'gave no response' : `gave no response (${kind})`;
}

/** The URL that the scanner requested and what it got, for an evidence text. */
export function describeResponse(response: HttpResponse): string {
  return `${response.requestedUrl} ${describeAnswer(response)}`;
}

/**
 * What a request for a document got, when the answer is not that document. A
 * site that answers each path with HTTP 200 gives a page, not the document.
 */
export function describeMissing(response: HttpResponse, document: string): string {
  if (!response.ok) return describeResponse(response);
  return `${describeResponse(response)} with a body that is not ${document}`;
}
