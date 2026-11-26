/**
 * Fetch and read the XML sitemap of a site: the sitemaps that robots.txt declares, then
 * `/sitemap.xml`. The scan follows an index two levels down, and requests a sample of the listed
 * pages.
 */

import type { HttpClient, HttpResponse } from '../net/http-client.js';
import { carriesNoEvidence } from '../net/http-client.js';
import { describeStatus } from './analysis/responses.js';
import type { SitemapReport, SitemapSample } from './types.js';

/** The declared sitemaps that the scan tries before `/sitemap.xml`. A site can declare hundreds. */
const MAX_DECLARED_SITEMAPS = 3;
/** The files that the scan reads below one index, on both levels. Each can be megabytes. */
const MAX_CHILD_SITEMAPS = 3;
/** The listed pages that the scan requests to verify that the URLs are live. */
const SAMPLED_URLS = 3;
/** The start of a sitemap is sufficient to find the first `<loc>` entries. */
const SITEMAP_MAX_BYTES = 512 * 1024;
/** The scan grades a sampled page on its status only. */
const SAMPLE_MAX_BYTES = 16 * 1024;

type SitemapKind = 'urlset' | 'index' | 'html' | 'gzip' | 'not-xml';

interface ParsedSitemap {
  readonly kind: SitemapKind;
  readonly locs: readonly string[];
}

export interface SitemapTarget {
  readonly origin: string;
  /** The origin of the final homepage URL. `/sitemap.xml` and a relative `Sitemap:` URL resolve against it. */
  readonly finalOrigin: string;
  readonly declared: readonly string[];
  readonly maxBytes: number;
}

interface Attempt {
  readonly url: string;
  readonly response: HttpResponse;
  readonly parsed: ParsedSitemap | null;
}

interface Findings {
  readonly problems: string[];
  compressed: boolean;
  incomplete: boolean;
}

/** Read the sitemap of an origin. Never throws. */
export async function fetchSitemap(
  http: HttpClient,
  target: SitemapTarget,
): Promise<SitemapReport> {
  const maxBytes = Math.min(target.maxBytes, SITEMAP_MAX_BYTES);
  const findings: Findings = { problems: [], compressed: false, incomplete: false };
  const attempt = async (url: string): Promise<Attempt> => {
    const response = await http.get(url, { maxBytes });
    return { url, response, parsed: parseResponse(response) };
  };

  const declared = resolveDeclared(target.declared, target.finalOrigin);
  const tried = declared.slice(0, MAX_DECLARED_SITEMAPS);
  // In parallel, because a declared sitemap that hangs must not delay the next one.
  const attempts = await Promise.all(tried.map(attempt));
  const declaredSitemap = firstSitemap(attempts, target, findings);
  const sourceDeclared = declaredSitemap !== null;
  const fallback = `${target.finalOrigin}/sitemap.xml`;
  const chosen =
    declaredSitemap ??
    (tried.includes(fallback) ? null : firstSitemap([await attempt(fallback)], target, findings));
  if (chosen?.parsed == null) {
    return {
      declared,
      source: null,
      sourceDeclared,
      isIndex: false,
      urls: [],
      samples: [],
      ...findings,
    };
  }

  const isIndex = chosen.parsed.kind === 'index';
  const { locs } = chosen.parsed;
  const urls = isIndex
    ? await readChildren({ url: chosen.url, locs }, { target, attempt, findings })
    : locs;
  const samples = await samplePages(http, onSite(urls, target, SAMPLED_URLS), findings);
  return { declared, source: chosen.url, sourceDeclared, isIndex, urls, samples, ...findings };
}

const isSitemap = (parsed: ParsedSitemap | null): boolean =>
  parsed?.kind === 'urlset' || parsed?.kind === 'index';

/** The first sitemap that lists a URL of the site. A site can declare one of another host first. */
function firstSitemap(
  attempts: readonly Attempt[],
  target: SitemapTarget,
  findings: Findings,
): Attempt | null {
  const readable = attempts.filter(({ parsed }) => isSitemap(parsed));
  const chosen =
    readable.find(({ parsed }) => onSite(parsed?.locs ?? [], target, 1).length > 0) ?? readable[0];
  for (const result of attempts) {
    if (result === chosen) return result;
    record(result, findings);
  }
  // A declared sitemap that the scan did not request could be the right one.
  if (attempts.some(({ response }) => carriesNoEvidence(response.failure))) {
    findings.incomplete = true;
  }
  return null;
}

function record({ url, response, parsed }: Attempt, findings: Findings): void {
  if (parsed === null) {
    findings.problems.push(`${url}: ${describeStatus(response)}`);
    return;
  }
  if (parsed.kind === 'urlset' || parsed.kind === 'index') return;
  if (parsed.kind === 'gzip') findings.compressed = true;
  findings.problems.push(`${url}: ${KIND_PROBLEMS[parsed.kind]}`);
}

/** The declared URLs, absolute and without duplicates. robots-parser keeps a relative URL. */
function resolveDeclared(declared: readonly string[], origin: string): string[] {
  const unique = new Set<string>();
  for (const url of declared) {
    const href = hrefOf(url, origin);
    if (href !== null) unique.add(href);
  }
  return [...unique];
}

const KIND_PROBLEMS: Readonly<Record<Exclude<SitemapKind, 'urlset' | 'index'>, string>> = {
  html: 'an HTML page, not an XML sitemap',
  // The HTTP client decodes a gzip Content-Encoding, but a `.xml.gz` file is gzip data in the body.
  gzip: 'a gzip-compressed file, which the scanner does not decompress',
  'not-xml': 'not an XML sitemap (no <urlset> or <sitemapindex> root)',
};

const TOO_DEEP = 'a sitemap index 2 levels below the first, which the scanner does not read';

interface Child {
  readonly url: string;
  readonly nested: boolean;
}

/** The files of an index that are on the site and not seen. The call marks each one as seen. */
function unseenChildren(
  locs: readonly string[],
  target: SitemapTarget,
  seen: Set<string>,
  nested: boolean,
): Child[] {
  // The limit leaves room for the URLs that the filter removes.
  const fresh = onSite(locs, target, MAX_CHILD_SITEMAPS + seen.size).filter(
    (url) => !seen.has(url),
  );
  for (const url of fresh) seen.add(url);
  return fresh.map((url) => ({ url, nested }));
}

interface IndexWalk {
  readonly target: SitemapTarget;
  readonly attempt: (url: string) => Promise<Attempt>;
  readonly findings: Findings;
  /** The scan requests each URL once, so an index that lists itself costs no more. */
  readonly seen: Set<string>;
}

async function readChild(
  child: Child,
  { target, attempt, findings, seen }: IndexWalk,
): Promise<{ urls: readonly string[]; next: Child[]; refused: boolean }> {
  const result = await attempt(child.url);
  record(result, findings);
  const { parsed } = result;
  const file = { urls: [], next: [], refused: carriesNoEvidence(result.response.failure) };
  if (parsed?.kind === 'urlset') return { ...file, urls: parsed.locs };
  if (parsed?.kind !== 'index') return file;
  if (!child.nested) return { ...file, next: unseenChildren(parsed.locs, target, seen, true) };
  findings.problems.push(`${child.url}: ${TOO_DEEP}`);
  return file;
}

/**
 * Read the files below an index in sequence, until URLs are available. Large sites list an index in
 * an index, so the files of such a child come next, one level only.
 */
async function readChildren(
  index: { readonly url: string; readonly locs: readonly string[] },
  walk: Omit<IndexWalk, 'seen'>,
): Promise<string[]> {
  const urls: string[] = [];
  const seen = new Set([index.url]);
  const pending = unseenChildren(index.locs, walk.target, seen, false);
  let refused = false;
  for (let read = 0; read < MAX_CHILD_SITEMAPS && urls.length < SAMPLED_URLS; read += 1) {
    const child = pending.shift();
    if (child === undefined) break;
    const file = await readChild(child, { ...walk, seen });
    urls.push(...file.urls);
    pending.unshift(...file.next);
    refused ||= file.refused;
  }
  // An index without URLs is not evidence when the scan did not request a child.
  if (urls.length === 0 && refused) walk.findings.incomplete = true;
  return urls;
}

/** At most `limit` distinct URLs on the scanned site: a sitemap is no reason to contact another. */
function onSite(urls: readonly string[], target: SitemapTarget, limit: number): string[] {
  const unique = new Set<string>();
  for (const url of urls) {
    const { origin } = new URL(url);
    if (origin === target.origin || origin === target.finalOrigin) unique.add(url);
    if (unique.size >= limit) break;
  }
  return [...unique];
}

async function samplePages(
  http: HttpClient,
  urls: readonly string[],
  findings: Findings,
): Promise<SitemapSample[]> {
  return Promise.all(
    urls.map(async (url) => {
      const response = await http.get(url, { maxBytes: SAMPLE_MAX_BYTES });
      if (carriesNoEvidence(response.failure)) findings.incomplete = true;
      return { url, ok: response.ok, status: describeStatus(response) };
    }),
  );
}

function parseResponse(response: HttpResponse): ParsedSitemap | null {
  if (!response.ok) return null;
  const contentType = response.headers.text('content-type').toLowerCase();
  if (GZIP_TYPE.test(contentType) || response.body.startsWith(GZIP_MAGIC)) {
    return { kind: 'gzip', locs: [] };
  }
  const parsed = parseSitemapXml(response.body);
  if (parsed.kind === 'not-xml' && contentType.includes('html')) return { kind: 'html', locs: [] };
  return parsed;
}

const GZIP_TYPE = /\bgzip\b/;
/** The first gzip byte, which stays the same after UTF-8 decoding. */
const GZIP_MAGIC = '\u001f';

/**
 * Read the root element and the `<loc>` entries of a sitemap with `indexOf`, linear in the body,
 * because the site controls the body. `<loc>` counts only with the prefix of the root element, so
 * `<image:loc>` is not a page URL.
 */
function parseSitemapXml(body: string): ParsedSitemap {
  const root = rootElement(body);
  if (root === null) return { kind: 'not-xml', locs: [] };
  const colon = root.name.indexOf(':');
  const local = root.name.slice(colon + 1).toLowerCase();
  if (local === 'html') return { kind: 'html', locs: [] };
  if (local !== 'urlset' && local !== 'sitemapindex') return { kind: 'not-xml', locs: [] };

  const prefix = root.name.slice(0, colon + 1);
  return {
    kind: local === 'urlset' ? 'urlset' : 'index',
    locs: urlsOf(body, `${prefix}loc`, root.end),
  };
}

function rootElement(body: string): { name: string; end: number } | null {
  let open = body.indexOf('<');
  while (open !== -1) {
    const terminator = MARKUP_TERMINATORS.find(([start]) => body.startsWith(start, open))?.[1];
    if (terminator === undefined) {
      const name = ELEMENT_NAME.exec(body.slice(open + 1, open + 1 + MAX_NAME_LENGTH))?.[0];
      const end = body.indexOf('>', open);
      return name === undefined || end === -1 ? null : { name, end: end + 1 };
    }
    const end = body.indexOf(terminator, open);
    if (end === -1) return null;
    open = body.indexOf('<', end + terminator.length);
  }
  return null;
}

/** The markup before the root element, and the end of each kind. The comment comes before `<!`. */
const MARKUP_TERMINATORS: readonly (readonly [string, string])[] = [
  ['<?', '?>'],
  ['<!--', '-->'],
  ['<!', '>'],
];

const ELEMENT_NAME = /^[A-Za-z_][\w.:-]*/;
const MAX_NAME_LENGTH = 128;

/**
 * The URL in each `<tag>...</tag>`. The URL parser encodes or removes a control character, which a
 * terminal can run as an escape.
 */
function urlsOf(body: string, tag: string, from: number): string[] {
  const open = `<${tag}>`;
  const close = `</${tag}>`;
  const values: string[] = [];
  let index = from;
  for (;;) {
    const start = body.indexOf(open, index);
    if (start === -1) break;
    const contentStart = start + open.length;
    const end = body.indexOf(close, contentStart);
    if (end === -1) break;
    const href = hrefOf(decodeXmlText(body.slice(contentStart, end)));
    if (href !== null) values.push(href);
    index = end + close.length;
  }
  return values;
}

const CDATA_OPEN = '<![CDATA[';
const CDATA_CLOSE = ']]>';
const ENTITY = /&(?:#x([\da-f]{1,6})|#(\d{1,7})|(amp|lt|gt|quot|apos));/gi;
const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};

function decodeXmlText(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith(CDATA_OPEN) && trimmed.endsWith(CDATA_CLOSE)) {
    return trimmed.slice(CDATA_OPEN.length, -CDATA_CLOSE.length);
  }
  return trimmed.replace(ENTITY, (whole, hex?: string, decimal?: string, name?: string) => {
    if (name !== undefined) return NAMED_ENTITIES[name.toLowerCase()] ?? whole;
    const code = hex !== undefined ? Number.parseInt(hex, 16) : Number(decimal);
    return code <= MAX_CODE_POINT ? String.fromCodePoint(code) : whole;
  });
}

const MAX_CODE_POINT = 0x10ffff;

function hrefOf(url: string, base?: string): string | null {
  try {
    return new URL(url, base).href;
  } catch {
    return null;
  }
}
