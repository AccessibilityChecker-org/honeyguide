/**
 * A page in jsdom plus a stub network, for the tests of the style sheet loader.
 *
 * The page has one link that the rules report unless a sheet hides it, and one
 * `<div>` that the rules report only when a sheet gives it a pointer cursor.
 * So a test sees whether jsdom applies a sheet through the findings alone.
 */

import { JSDOM } from 'jsdom';

import { loadStyleSheets, requestSheet } from '../../src/cli/style-sheets.js';
import type { StyleSheetLoad } from '../../src/cli/style-sheets.js';
import { scanDom } from '../../src/index.js';
import { ScanBudget } from '../../src/net/budget.js';
import { HttpClient } from '../../src/net/http-client.js';
import type { FetchLike } from '../../src/net/http-client.js';
import { UrlPolicy } from '../../src/net/url-policy.js';
import type { RecordedRequest, StubResponseSpec } from './net.js';
import { stubFetch, stubResolver } from './net.js';

const PAGE_URL = 'https://shop.example/';

/** Hides the link of the page. */
export const HIDE_LINK = '.vague { display: none }';
/** Makes the `<div>` of the page look clickable. */
export const POINTER_CARD = '.card { cursor: pointer }';

const BODY = '<a class="vague" href="/more">click here</a><div class="card">Trail boots</div>';

export function css(text: string, headers: Record<string, string> = {}): StubResponseSpec {
  return { headers: { 'content-type': 'text/css; charset=utf-8', ...headers }, chunks: [text] };
}

export interface LoadOptions {
  readonly maxTotalBytes?: number;
  readonly maxRequests?: number;
  readonly requestTimeoutMs?: number;
  /** Hostname to addresses. A name that is not here resolves to a public address. */
  readonly dns?: Readonly<Record<string, readonly string[]>>;
  /** A transport in place of the route table. */
  readonly fetch?: FetchLike;
  /** More content for the `<body>` of the page. */
  readonly body?: string;
}

export interface LoadResult extends StyleSheetLoad {
  /** The URL of each request that reached the transport, in order. */
  readonly requested: readonly string[];
  readonly requests: readonly RecordedRequest[];
  /** True when the rules report the link of the page: no sheet hides it. */
  readonly linkReported: boolean;
  /** True when the rules report the `<div>` of the page: a sheet gives it a pointer cursor. */
  readonly cardReported: boolean;
  readonly doc: Document;
}

/** Load the sheets of a page with this `<head>` content, then scan the page. */
export async function loadPage(
  head: string,
  routes: Readonly<Record<string, StubResponseSpec>>,
  options: LoadOptions = {},
): Promise<LoadResult> {
  const stub = stubFetch((url) => routes[url]);
  const client = new HttpClient({
    fetchImpl: options.fetch ?? stub.fetch,
    policy: new UrlPolicy({ resolve: stubResolver(options.dns ?? {}) }),
    budget: new ScanBudget({
      deadlineMs: 60_000,
      maxTotalBytes: options.maxTotalBytes ?? 64 * 1024 * 1024,
      maxRequests: options.maxRequests ?? 1_000,
    }),
    userAgent: 'honeyguide-test',
    ...(options.requestTimeoutMs === undefined
      ? {}
      : { requestTimeoutMs: options.requestTimeoutMs }),
  });
  const dom = new JSDOM(
    `<!doctype html><html lang="en"><head><title>Shop</title>${head}</head><body>${BODY}${options.body ?? ''}</body></html>`,
    { url: PAGE_URL },
  );
  const doc = dom.window.document as unknown as Document;
  const load = await loadStyleSheets(doc, async (url, origins) =>
    requestSheet(client, url, origins),
  );
  const results = scanDom(doc);
  const reported = [...results.violations, ...results.incomplete].flatMap((finding) =>
    finding.nodes.map((node) => node.html),
  );
  return {
    ...load,
    requested: stub.requests.map((request) => request.url),
    requests: stub.requests,
    linkReported: reported.some((html) => html.includes('class="vague"')),
    cardReported: reported.some((html) => html.includes('class="card"')),
    doc,
  };
}
