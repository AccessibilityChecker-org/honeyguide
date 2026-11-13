/**
 * Fetch and read a site's XML sitemap.
 *
 * The sitemaps robots.txt declares come first, then `/sitemap.xml`. A sitemap
 * index is followed one level down. A sample of the listed pages is then
 * requested, because a sitemap that lists dead URLs tells an agent nothing.
 *
 * Every request goes through the scan's HTTP client, so the URL policy and the
 * scan budget apply to each of them. The counts below keep the cost of a large
 * site close to the cost of a small one.
 */

import type { HttpClient, HttpResponse } from '../net/http-client.js';
import { wasNeverSent } from '../net/http-client.js';
import { describeStatus } from './support.js';
import type { SitemapReport, SitemapSample } from './types.js';

/** Declared sitemaps tried before `/sitemap.xml`. A site can declare hundreds. */
const MAX_DECLARED_SITEMAPS = 3;
/** Child sitemaps read from one index. Each one can be megabytes. */
const MAX_CHILD_SITEMAPS = 3;
/** Listed pages requested to verify that the sitemap points at live URLs. */
const SAMPLED_URLS = 3;
/** The leading part of a sitemap is enough to find the first few `<loc>` entries. */
const SITEMAP_MAX_BYTES = 512 * 1024;
/** A sampled page is graded on its status only. */
const SAMPLE_MAX_BYTES = 16 * 1024;

/** Which XML document a sitemap body is, or why it is not one. */
type SitemapKind = 'urlset' | 'index' | 'html' | 'gzip' | 'not-xml';

interface ParsedSitemap {
  readonly kind: SitemapKind;
  readonly locs: readonly string[];
}

/** The origin a sitemap belongs to, and the sitemaps its robots.txt declares. */
export interface SitemapTarget {
  readonly origin: string;
  readonly finalOrigin: string;
  readonly declared: readonly string[];
  readonly maxBytes: number;
}

/** Read the sitemap of an origin. Never throws. */
export async function fetchSitemap(
  http: HttpClient,
  target: SitemapTarget,
): Promise<SitemapReport> {
  const maxBytes = Math.min(target.maxBytes, SITEMAP_MAX_BYTES);
  const problems: string[] = [];
  let incomplete = false;

  const read = async (url: string): Promise<ParsedSitemap | null> => {
    const response = await http.get(url, { maxBytes });
    if (wasNeverSent(response.failure)) incomplete = true;
    const parsed = parseResponse(response);
    if (parsed === null) problems.push(`${url}: ${describeStatus(response)}`);
    else if (parsed.kind !== 'urlset' && parsed.kind !== 'index') {
      problems.push(`${url}: ${KIND_PROBLEMS[parsed.kind]}`);
    }
    return parsed;
  };

  const declared = target.declared.slice(0, MAX_DECLARED_SITEMAPS);
  const fallback = `${target.origin}/sitemap.xml`;
  const candidates = [
    ...declared.map((url) => ({ url, declared: true })),
    // A declared `/sitemap.xml` that failed does not need a second request.
    ...(declared.includes(fallback) ? [] : [{ url: fallback, declared: false }]),
  ];
  for (const candidate of candidates) {
    const parsed = await read(candidate.url);
    if (parsed === null || (parsed.kind !== 'urlset' && parsed.kind !== 'index')) continue;

    const isIndex = parsed.kind === 'index';
    const urls = isIndex ? await readChildren(parsed.locs, read) : parsed.locs;
    const samples = await samplePages(http, sameOrigin(urls, target), (sample) => {
      if (wasNeverSent(sample.failure)) incomplete = true;
    });
    return {
      declared: target.declared,
      source: candidate.url,
      sourceDeclared: candidate.declared,
      isIndex,
      urls,
      samples,
      problems,
      incomplete,
    };
  }

  return {
    declared: target.declared,
    source: null,
    sourceDeclared: false,
    isIndex: false,
    urls: [],
    samples: [],
    problems,
    incomplete,
  };
}

const KIND_PROBLEMS: Readonly<Record<Exclude<SitemapKind, 'urlset' | 'index'>, string>> = {
  html: 'an HTML page, not an XML sitemap',
  // The HTTP client decodes a gzip Content-Encoding, but a `.xml.gz` file is
  // gzip data in the body itself, which the scanner does not decompress.
  gzip: 'a gzip-compressed file, which the scanner does not decompress',
  'not-xml': 'not an XML sitemap (no <urlset> or <sitemapindex> root)',
};

/** Read child sitemaps one at a time, and stop once there are URLs to sample. */
async function readChildren(
  children: readonly string[],
  read: (url: string) => Promise<ParsedSitemap | null>,
): Promise<string[]> {
  const urls: string[] = [];
  for (const child of children.slice(0, MAX_CHILD_SITEMAPS)) {
    const parsed = await read(child);
    // One level only: an index inside an index is not followed.
    if (parsed?.kind === 'urlset') urls.push(...parsed.locs);
    if (urls.length >= SAMPLED_URLS) break;
  }
  return urls;
}

/** Listed URLs on the scanned site. A sitemap is no reason to contact another one. */
function sameOrigin(urls: readonly string[], target: SitemapTarget): string[] {
  const unique = new Set<string>();
  for (const url of urls) {
    const origin = originOf(url);
    if (origin === target.origin || origin === target.finalOrigin) unique.add(url);
    if (unique.size >= SAMPLED_URLS) break;
  }
  return [...unique];
}

async function samplePages(
  http: HttpClient,
  urls: readonly string[],
  onResponse: (response: HttpResponse) => void,
): Promise<SitemapSample[]> {
  return Promise.all(
    urls.map(async (url) => {
      const response = await http.get(url, { maxBytes: SAMPLE_MAX_BYTES });
      onResponse(response);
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
/** The first gzip byte, which survives UTF-8 decoding; the second does not. */
const GZIP_MAGIC = '\u001f';

/**
 * Read the root element and the `<loc>` entries of a sitemap.
 *
 * No XML library is a runtime dependency, and a sitemap needs only this much.
 * The scan is `indexOf`-based and linear in the body, because the body is
 * site-controlled and a backtracking pattern over it can block the event loop.
 * `<loc>` counts only with the root element's prefix, so an extension such as
 * `<image:loc>` is not read as a page URL.
 */
function parseSitemapXml(body: string): ParsedSitemap {
  const root = rootElement(body);
  if (root === null) return { kind: 'not-xml', locs: [] };
  const local = root.name.slice(root.name.indexOf(':') + 1).toLowerCase();
  if (local === 'html') return { kind: 'html', locs: [] };
  if (local !== 'urlset' && local !== 'sitemapindex') return { kind: 'not-xml', locs: [] };

  const prefix = root.name.includes(':') ? root.name.slice(0, root.name.indexOf(':') + 1) : '';
  return {
    kind: local === 'urlset' ? 'urlset' : 'index',
    locs: textOf(body, `${prefix}loc`, root.end),
  };
}

/** The first element name and where its start tag ends, past prolog, comments and doctype. */
function rootElement(body: string): { name: string; end: number } | null {
  let open = body.indexOf('<');
  while (open !== -1) {
    const terminator = MARKUP_TERMINATORS.find(([start]) => body.startsWith(start, open))?.[1];
    if (terminator === undefined) return startTag(body, open);
    const end = body.indexOf(terminator, open);
    if (end === -1) return null;
    open = body.indexOf('<', end + terminator.length);
  }
  return null;
}

/** Markup before the root element, and where each kind ends. The comment comes before `<!`. */
const MARKUP_TERMINATORS: readonly (readonly [string, string])[] = [
  ['<?', '?>'],
  ['<!--', '-->'],
  ['<!', '>'],
];

const ELEMENT_NAME = /^[A-Za-z_][\w.:-]*/;
const MAX_NAME_LENGTH = 128;

function startTag(body: string, open: number): { name: string; end: number } | null {
  const match = ELEMENT_NAME.exec(body.slice(open + 1, open + 1 + MAX_NAME_LENGTH));
  if (match === null) return null;
  const end = body.indexOf('>', open);
  return end === -1 ? null : { name: match[0], end: end + 1 };
}

/** The decoded text of every `<tag>...</tag>` in the body, from `from` on. */
function textOf(body: string, tag: string, from: number): string[] {
  const open = `<${tag}>`;
  const close = `</${tag}>`;
  const values: string[] = [];
  let index = from;
  while (index < body.length) {
    const start = body.indexOf(open, index);
    if (start === -1) break;
    const contentStart = start + open.length;
    const end = body.indexOf(close, contentStart);
    if (end === -1) break;
    const value = decodeXmlText(body.slice(contentStart, end)).trim();
    if (value !== '') values.push(value);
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

function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}
