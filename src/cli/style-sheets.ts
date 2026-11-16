/**
 * The external style sheets of a page, for `honeyguide --dom`. The scan fetches each sheet through
 * its own HTTP client (`requestSheet`), so the URL policy, the pinned connection and the budget
 * apply. Each limit comes from 56 real pages with 465 sheets.
 */

import type { HttpClient } from '../net/http-client.js';

const MEBIBYTE = 1024 * 1024;

/** The `<link>` elements and `@import` rules that the scan reads. The largest page names 93. */
export const MAX_STYLE_SHEETS = 100;

/** One request for each sheet, plus redirect hops. No measured sheet had a redirect. */
export const MAX_STYLE_SHEET_REQUESTS = MAX_STYLE_SHEETS + 20;

/** The largest sheet is 3.2 MB; 99 of 100 sheets are below 1 MB. */
export const MAX_STYLE_SHEET_BYTES = 4 * MEBIBYTE;

/** The sheet bytes that jsdom gets for one page. The sheets of the largest page are 3.8 MB. */
export const MAX_STYLE_SHEET_TOTAL_BYTES = 8 * MEBIBYTE;

/**
 * 188 of the 465 measured sheets are on another site, so "same site only" loses 4 of 10 sheets. No
 * page names sheets on more than 3 other origins. A hostile page can name 100.
 */
export const MAX_OTHER_ORIGINS = 4;

/** jsdom 31 parses `@import` rules in quadratic time. No measured sheet has more than 3. */
const MAX_IMPORT_KEYWORDS = 100;

/** An `@import` keyword starts with `@i`, or with `@\` when it has an escape. */
const IMPORT_KEYWORD = /@[i\\]/gi;

export interface StyleSheetLoad {
  /** The `<link>` elements and `@import` rules whose sheet jsdom now applies. */
  readonly read: number;
  /** The sheets that a browser applies and this scan does not. */
  readonly unread: number;
}

export interface Sheet {
  readonly text: string;
  readonly bytes: number;
  /** The URL that gave the text, after redirects. An `@import` resolves against it. */
  readonly url: string;
}

/** Gives the sheet of a URL, or `null`. A redirect goes only to one of the origins. */
export type SheetSource = (url: string, origins: readonly string[]) => Promise<Sheet | null>;

interface ImportRule {
  readonly owner: HTMLStyleElement;
  readonly rule: CSSImportRule;
  readonly base: string;
}

/** The sheets that the page names, when the scan reads none of them. */
export function countStyleSheets(doc: Document): number {
  const imports = [...doc.querySelectorAll('style')].flatMap((style) => importsOf(style));
  return linksOf(doc).length + imports.length;
}

/** Fetch the sheets of the page for jsdom. An `@import` in an imported sheet is not followed. */
export async function loadStyleSheets(doc: Document, source: SheetSource): Promise<StyleSheetLoad> {
  const fetcher = new SheetFetcher(source, new URL(doc.URL).origin);
  const styles = [...doc.querySelectorAll('style')];
  const imports: ImportRule[] = styles.flatMap((style) =>
    importsOf(style).map((rule) => ({ owner: style, rule, base: doc.baseURI })),
  );
  let read = 0;
  let unread = 0;

  const links = linksOf(doc);
  const linked = await fetcher.fetchAll(links.map((link) => resolve(link.href, doc.baseURI)));
  links.forEach((link, index) => {
    const sheet = linked[index];
    if (sheet === null || sheet === undefined) {
      unread += 1;
      return;
    }
    const owner = styleElement(doc, sheet.text, link.media);
    link.replaceWith(owner);
    styles.push(owner);
    imports.push(...importsOf(owner).map((rule) => ({ owner, rule, base: sheet.url })));
    read += 1;
  });

  const imported = await fetcher.fetchAll(
    imports.map(({ owner, rule, base }) =>
      canFollow(owner, rule) ? resolve(rule.href, base) : null,
    ),
  );
  imports.forEach(({ owner, rule }, index) => {
    const sheet = imported[index];
    if (sheet === null || sheet === undefined) {
      unread += 1;
      return;
    }
    const style = styleElement(
      doc,
      sheet.text,
      owner.media === '' ? rule.media.mediaText : owner.media,
    );
    owner.before(style);
    styles.push(style);
    unread += importsOf(style).length;
    read += 1;
  });
  for (const style of styles) removeImports(style);
  return { read, unread };
}

/**
 * The `<link>` elements whose sheet a browser applies. A link in `<noscript>` counts: jsdom runs no
 * scripts, and such a link is often the fallback of a sheet that a script loads.
 */
function linksOf(doc: Document): HTMLLinkElement[] {
  return [
    ...doc.querySelectorAll<HTMLLinkElement>(
      'link[rel~="stylesheet" i][href]:not([href=""]):not([rel~="alternate" i]):not([disabled])',
    ),
  ];
}

/** The index of each `@import` rule of a `<style>` element. */
function importIndexes(style: HTMLStyleElement): number[] {
  const found: number[] = [];
  let index = 0;
  // A `<style>` element in `<svg>`, or of another type than CSS, has no sheet.
  for (const rule of style.sheet?.cssRules ?? []) {
    if ('href' in rule) found.push(index);
    else if (!('nameList' in rule)) break;
    index += 1;
  }
  return found;
}

function importsOf(style: HTMLStyleElement): CSSImportRule[] {
  return importIndexes(style).map((index) => style.sheet?.cssRules[index] as CSSImportRule);
}

/** jsdom cannot load an import rule, and it reads each one again for each element. */
function removeImports(style: HTMLStyleElement): void {
  // From the last rule to the first, so each index stays valid.
  for (const index of importIndexes(style).reverse()) style.sheet?.deleteRule(index);
}

/** A `<style>` element has one media list and no layer or condition: other imports stay unread. */
function canFollow(owner: HTMLStyleElement, rule: CSSImportRule): boolean {
  if (rule.layerName !== null || rule.supportsText !== null) return false;
  return owner.media === '' || rule.media.mediaText === '';
}

function styleElement(doc: Document, text: string, media: string): HTMLStyleElement {
  const style = doc.createElement('style');
  style.media = media;
  style.textContent = text;
  return style;
}

function resolve(reference: string, base: string): URL | null {
  try {
    const url = new URL(reference, base);
    url.hash = '';
    return url;
  } catch {
    return null;
  }
}

export async function requestSheet(
  client: HttpClient,
  url: string,
  origins: readonly string[],
): Promise<Sheet | null> {
  const response = await client.get(url, {
    headers: { accept: 'text/css,*/*;q=0.1' },
    maxBytes: MAX_STYLE_SHEET_BYTES,
    // A sheet that fails once stays unread; a second request adds load for little.
    noRetry: true,
    allowedOrigins: origins,
  });
  if (!response.ok || response.truncated) return null;
  // A browser in standards mode applies only this type. The check also keeps an HTML error page
  // out.
  if (!/^text\/css\b/i.test(response.headers.text('content-type'))) return null;
  if ((response.body.match(IMPORT_KEYWORD)?.length ?? 0) > MAX_IMPORT_KEYWORDS) return null;
  return { text: response.body, bytes: response.byteLength, url: response.url };
}

class SheetFetcher {
  private readonly source: SheetSource;
  /** The origin of the page first, then the other origins in document order. */
  private readonly origins: string[];
  private readonly sheets = new Map<string, Promise<Sheet | null>>();
  private admitted = 0;
  private appliedBytes = 0;

  constructor(source: SheetSource, pageOrigin: string) {
    this.source = source;
    this.origins = [pageOrigin];
  }

  /** One result for each URL, in the same order. `null` is a sheet that the scan did not read. */
  async fetchAll(urls: readonly (URL | null)[]): Promise<(Sheet | null)[]> {
    // Each URL passes the limits before the first request starts, so the response order has no
    // effect, and a request can follow a redirect to an origin that a later URL names.
    const admitted = urls.map((url) => (url !== null && this.admit(url) ? url.href : null));
    const pending = admitted.map(async (href) => (href === null ? null : this.sheetFor(href)));
    return (await Promise.all(pending)).map((sheet) => {
      if (sheet === null || this.appliedBytes + sheet.bytes > MAX_STYLE_SHEET_TOTAL_BYTES) {
        return null;
      }
      this.appliedBytes += sheet.bytes;
      return sheet;
    });
  }

  private admit(url: URL): boolean {
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
    if (this.admitted >= MAX_STYLE_SHEETS) return false;
    if (!this.origins.includes(url.origin)) {
      if (this.origins.length > MAX_OTHER_ORIGINS) return false;
      this.origins.push(url.origin);
    }
    this.admitted += 1;
    return true;
  }

  private sheetFor(href: string): Promise<Sheet | null> {
    let sheet = this.sheets.get(href);
    if (sheet === undefined) {
      sheet = this.source(href, [...this.origins]);
      this.sheets.set(href, sheet);
    }
    return sheet;
  }
}
