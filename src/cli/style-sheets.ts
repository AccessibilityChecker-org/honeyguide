/**
 * The external style sheets of a page, for `honeyguide --dom`.
 *
 * jsdom fetches nothing here. The scan fetches each sheet through its own HTTP
 * client (`requestSheet`), so the URL policy, the DNS check, the pinned
 * connection and the budget apply to a sheet as they apply to the page. Then
 * it gives the text to jsdom in a `<style>` element at the position of the
 * `<link>` element.
 *
 * Every limit comes from 56 real pages with 465 sheets, measured in November
 * 2026. A sheet that the scan does not apply stays in the unread count.
 */

import type { HttpClient } from '../net/http-client.js';

const MEBIBYTE = 1024 * 1024;

/**
 * The `<link>` elements and `@import` rules that the scan reads for one page.
 * The page with the most sheets names 93; the next one names 48.
 */
export const MAX_STYLE_SHEETS = 100;

/** One request for each sheet, plus redirect hops. No measured sheet had a redirect. */
export const MAX_STYLE_SHEET_REQUESTS = MAX_STYLE_SHEETS + 20;

/** The largest sheet is 3.2 MB; 99 of 100 sheets are below 1 MB. */
export const MAX_STYLE_SHEET_BYTES = 4 * MEBIBYTE;

/**
 * The sheet bytes that jsdom gets for one page, and the bytes added to the
 * budget of the DOM phase. A sheet that the page names twice counts twice,
 * because jsdom gets two copies. The sheets of the largest page are 3.8 MB
 * together.
 */
export const MAX_STYLE_SHEET_TOTAL_BYTES = 8 * MEBIBYTE;

/**
 * 188 of the 465 sheets are on another site than the page, so a rule of "same
 * site only" loses 4 of 10 sheets. No page names sheets on more than 3 other
 * origins. The limit keeps a hostile page from a request to each of 100 hosts.
 */
export const MAX_OTHER_ORIGINS = 4;

/**
 * jsdom 31 parses `@import` rules in quadratic time: 40,000 rules take 4.5
 * seconds. No measured sheet has more than 3.
 */
const MAX_IMPORT_KEYWORDS = 100;

/** An `@import` keyword starts with `@i`, or with `@\` when it has an escape. */
const IMPORT_KEYWORD = /@[i\\]/gi;

export interface StyleSheetLoad {
  /** The `<link>` elements and `@import` rules whose sheet jsdom now applies. */
  readonly read: number;
  /** The ones that a browser applies and this scan does not. */
  readonly unread: number;
}

export interface Sheet {
  readonly text: string;
  readonly bytes: number;
  /** The URL that gave the text, after redirects. An `@import` resolves against it. */
  readonly url: string;
}

/**
 * Gives the sheet of a URL, or `null` for a sheet that the scan does not read.
 * A redirect goes only to one of the origins.
 */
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

/**
 * Fetch the sheets of the page and give them to jsdom.
 *
 * The scan follows an `@import` rule in a sheet of the page, because the 560
 * false findings on docs.python.org come from such a sheet. It does not follow
 * an `@import` rule in an imported sheet.
 */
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
 * The `<link>` elements whose sheet a browser applies. A link in `<noscript>`
 * counts: jsdom reads the page with scripts off, and such a link is often the
 * fallback of a sheet that a script loads for every other user.
 */
function linksOf(doc: Document): HTMLLinkElement[] {
  return [
    ...doc.querySelectorAll<HTMLLinkElement>(
      'link[rel~="stylesheet" i][href]:not([href=""]):not([rel~="alternate" i]):not([disabled])',
    ),
  ];
}

/**
 * The index of each `@import` rule of a `<style>` element. Such a rule is
 * valid only before all other rules, except `@layer` statements.
 */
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

/**
 * jsdom cannot load an import rule, and it reads each one again for each
 * element: 10,000 such rules made the scan of 2,000 elements take 3.5 seconds.
 * The scan has counted or loaded each rule at this point.
 */
function removeImports(style: HTMLStyleElement): void {
  // From the last rule to the first, so each index stays valid.
  for (const index of importIndexes(style).reverse()) style.sheet?.deleteRule(index);
}

/**
 * A `<style>` element has one media list and no layer or condition. The scan
 * cannot express an import that needs more, so it does not fetch that sheet.
 */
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

/** Fetch one sheet with the limits of a sheet request. */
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
    // A redirect goes only to an origin that the page itself names.
    allowedOrigins: origins,
  });
  if (!response.ok || response.truncated) return null;
  // A browser in standards mode applies only a response of this type. The
  // check also keeps an HTML error page out of the cascade.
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
    // Every URL passes the limits before the first request starts, so the
    // result does not depend on which response arrives first, and each request
    // can follow a redirect to an origin that a later URL names.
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
