/** The bodies of a recording: a page, a sitemap, a robots.txt file, JSON, YAML or text. */
import { isRecord } from '../../src/validate.js';
import type { RawExchange } from '../site-recording.js';
import { sanitisePage } from './html.js';
import { maskRun, maskText, scrubSecrets } from './text.js';
import { mapLoose, sanitiseText } from './urls.js';
import type { UrlMapper } from './urls.js';

const ROBOTS_DIRECTIVE =
  /^\s*(?:user-agent|allow|disallow|sitemap|content-signal|crawl-delay)\s*:/i;
const ROBOTS_SITEMAP = /^(\s*sitemap\s*:\s*)(\S+)/i;

/** Keep the directives of a robots.txt file. A comment can name a person. */
const sanitiseRobots = (text: string, base: string, mapUrl: UrlMapper): string =>
  text
    .split('\n')
    .filter((line) => ROBOTS_DIRECTIVE.test(line))
    .map((line) => {
      const directive = line.split('#')[0] ?? '';
      const sitemap = ROBOTS_SITEMAP.exec(directive);
      if (sitemap === null) return directive.trimEnd();
      return `${sitemap[1] ?? ''}${mapLoose(mapUrl, sitemap[2] ?? '', base)}`;
    })
    .join('\n');

const SITEMAP_ROOT = /<((?:[\w-]+:)?(urlset|sitemapindex))[\s>]/i;
/** The scanner reads only the first URLs of a sitemap. */
const SITEMAP_ENTRIES_KEPT = 20;

const decodeXml = (text: string): string =>
  text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');

const encodeXml = (text: string): string =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** A sitemap with the first URLs only, or null for a body that is no sitemap. */
const sanitiseSitemap = (xml: string, base: string, mapUrl: UrlMapper): string | null => {
  const root = SITEMAP_ROOT.exec(xml.slice(0, 2048));
  if (root === null) return null;
  const prefix = (root[1] ?? '').slice(0, (root[1] ?? '').indexOf(':') + 1);
  const isIndex = (root[2] ?? '').toLowerCase() === 'sitemapindex';
  const entry = isIndex ? 'sitemap' : 'url';
  const locs = [...xml.matchAll(new RegExp(`<${prefix}loc>([^<]*)</${prefix}loc>`, 'g'))]
    .slice(0, SITEMAP_ENTRIES_KEPT)
    .map((match) => mapLoose(mapUrl, decodeXml((match[1] ?? '').trim()), base))
    .map((url) => `<${entry}><loc>${encodeXml(url)}</loc></${entry}>`);
  const name = isIndex ? 'sitemapindex' : 'urlset';
  return `<?xml version="1.0" encoding="UTF-8"?><${name} xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${locs.join('')}</${name}>`;
};

/** The keys of an OpenAPI document that hold free text. All other strings have a meaning. */
const OPENAPI_TEXT_KEY = /^(?:description|summary|title|example|examples|contact|license)$|^x-/;
/** The keys of another JSON document that can hold a name or a sentence. */
const JSON_TEXT_KEY = /name|author|contact|email|description|title|summary|comment|text|message/i;

const maskJson = (value: unknown, textKey: RegExp, mapUrl: UrlMapper, isText = false): unknown => {
  if (typeof value === 'string') {
    if (isText) return maskRun(value);
    return URL.canParse(value) && /^https?:/.test(value) ? mapUrl(value) : scrubSecrets(value);
  }
  if (Array.isArray(value)) return value.map((entry) => maskJson(entry, textKey, mapUrl, isText));
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([name, entry]) => [
      name,
      maskJson(entry, textKey, mapUrl, isText || textKey.test(name)),
    ]),
  );
};

const OPENAPI_KEY = /"(?:openapi|swagger)"/;
const YAML_OPENAPI_KEY = /^["']?(?:openapi|swagger)["']?[ \t]*:/m;

/** A sanitised body. `padTo` is the size of a cut body, of which the recording keeps the start. */
export interface CleanBody {
  readonly text: string;
  readonly padTo?: number;
}

const sanitiseJson = (raw: RawExchange, mapUrl: UrlMapper): CleanBody => {
  if (raw.cutAt !== undefined) {
    // The scanner cannot parse a cut document. It reads the start and the size.
    const start = OPENAPI_KEY.test(raw.body) ? '{"openapi":"3.0.0","info":"' : '{"cut":"';
    return { text: start, padTo: raw.cutAt };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.body);
  } catch {
    return { text: maskText(raw.body) };
  }
  const isOpenApi = isRecord(parsed) && ('openapi' in parsed || 'swagger' in parsed);
  const textKey = isOpenApi ? OPENAPI_TEXT_KEY : JSON_TEXT_KEY;
  return { text: JSON.stringify(maskJson(parsed, textKey, mapUrl)) };
};

const FULL_TEXT_KEPT = 2_000;

/** The first byte of gzip data. The scanner knows a compressed sitemap by it. */
const GZIP_MAGIC = '\u001f';

export const sanitiseBody = (raw: RawExchange, mapUrl: UrlMapper): CleanBody => {
  const { body, url } = raw;
  if (body.startsWith(GZIP_MAGIC)) return { text: GZIP_MAGIC };
  if (/^\s*</.test(body)) {
    return { text: sanitiseSitemap(body, url, mapUrl) ?? sanitisePage(body, url, mapUrl) };
  }
  if (new URL(url).pathname.endsWith('/robots.txt')) {
    return { text: sanitiseRobots(body, url, mapUrl) };
  }
  if (/^\s*[[{]/.test(body)) return sanitiseJson(raw, mapUrl);
  // A YAML OpenAPI document has no free text that the scanner can find by a key.
  if (YAML_OPENAPI_KEY.test(body)) return { text: scrubSecrets(body) };
  // The scanner reads of this file only that it is text.
  const text = new URL(url).pathname.endsWith('/llms-full.txt')
    ? body.slice(0, FULL_TEXT_KEPT)
    : body;
  return { text: sanitiseText(text, url, mapUrl) };
};
