/**
 * Makes a recording that the repo can hold: no personal data, no cookies, no
 * tokens, and small.
 *
 * A recorded page keeps what the checks measure: the structure, the length of
 * each text, the words that a check looks for, and each URL that the scanner
 * can request. All other text becomes `x`, and all other path segments of a
 * URL become a number.
 */
import { isIP } from 'node:net';

import parsePolicy from 'content-security-policy-parser';
import { parse, serialize } from 'parse5';
import type { DefaultTreeAdapterMap } from 'parse5';

import { INLINE_HIDDEN } from '../src/markup-hidden.js';
import { isChallengePage } from '../src/readiness/bot-protection.js';
import { apiDescriptionLinks } from '../src/readiness/link-header.js';
import { RESOURCE_PATHS } from '../src/readiness/types.js';
import { isRecord } from '../src/validate.js';
import { encodeBody, requestKey } from './site-recording.js';
import type { Exchange, RawExchange, Recording } from './site-recording.js';

type UrlMapper = (url: string, base?: string) => string;

type ParentNode = DefaultTreeAdapterMap['parentNode'];
type ChildNode = DefaultTreeAdapterMap['childNode'];
type Element = DefaultTreeAdapterMap['element'];

/** The words that a check looks for in the text of a page or of a link. */
const KEPT_WORDS: ReadonlySet<string> = new Set(
  (
    'api reference docs developer rest graphql openapi endpoint mcp add to cart bag buy now shop ' +
    'about us contact privacy policy notice statement pricing click here link this read more ' +
    'learn details view open continue go see sitemap llms txt'
  ).split(' '),
);

/** The terms that a check finds in the middle of a word or of a path segment. */
const KEPT_TERMS = ['pricing', 'mcp', 'sitemap', 'llms', 'graphql', 'openapi', 'swagger'];

const maskCharacter = (character: string): string => (/[0-9]/.test(character) ? '0' : 'x');

const maskWord = (word: string): string => {
  const lower = word.toLowerCase();
  if (KEPT_WORDS.has(lower)) return word;
  const kept = new Set<number>();
  for (const term of KEPT_TERMS) {
    for (let at = lower.indexOf(term); at !== -1; at = lower.indexOf(term, at + 1)) {
      for (let index = at; index < at + term.length; index += 1) kept.add(index);
    }
  }
  let masked = '';
  for (let index = 0; index < word.length; index += 1) {
    const character = word.charAt(index);
    masked += kept.has(index) ? character : maskCharacter(character);
  }
  return masked;
};

const LAST_ASCII = 0x7f;
const EMAIL_NAME = /[\w.+-]+$/;
const EMAIL_HOST = /^[\w-]+(?:\.[\w-]+)+/;
/** The longest name and the longest host of an email address (RFC 5321). */
const EMAIL_NAME_LIMIT = 64;
const EMAIL_HOST_LIMIT = 255;

/**
 * Replace each email address. The search starts at each `@` and reads a
 * limited part on each side, so a long text costs linear time.
 */
const replaceEmails = (text: string, replacement: (email: string) => string): string => {
  let result = '';
  let last = 0;
  for (let at = text.indexOf('@'); at !== -1; at = text.indexOf('@', at + 1)) {
    const name = EMAIL_NAME.exec(text.slice(Math.max(last, at - EMAIL_NAME_LIMIT), at))?.[0];
    const host = EMAIL_HOST.exec(text.slice(at + 1, at + 1 + EMAIL_HOST_LIMIT))?.[0];
    if (name === undefined || host === undefined) continue;
    result += text.slice(last, at - name.length) + replacement(`${name}@${host}`);
    last = at + 1 + host.length;
  }
  return result + text.slice(last);
};

/**
 * Replace each letter and each digit, and keep the length. Punctuation and
 * white space stay, because the structure of a Markdown file is made of them.
 */
const maskText = (text: string): string =>
  replaceEmails(text, (email) => email.replace(/\w/g, 'x')).replace(
    /[A-Za-z0-9]+|\P{ASCII}/gu,
    (run) => (run.charCodeAt(0) > LAST_ASCII ? 'x'.repeat(run.length) : maskWord(run)),
  );

const NONCE_OR_HASH = /\b(nonce|sha256|sha384|sha512)-[A-Za-z0-9+/=_-]+/g;
const OPAQUE_VALUE = /[A-Za-z0-9+=_-]{32,}/g;

/** A run of the characters of an IP address. Each character is read once. */
const ADDRESS_RUN = /[0-9A-Fa-f:.]+/g;
/** A shorter run is no address that names a host, such as `::` or `::1`. */
const SHORTEST_ADDRESS = '1.1.1.1'.length;

/** The address with each digit and letter masked, or null for text that is no address. */
const maskedAddress = (candidate: string): string | null =>
  candidate.length >= SHORTEST_ADDRESS && isIP(candidate) !== 0
    ? candidate.replace(/\w/g, maskCharacter)
    : null;

/**
 * Mask each IP address, and keep its length, because a check counts the
 * length of a text. An echo service returns the address of the person who
 * made the recording. A dot at the end of a run ends a sentence, and an IPv4
 * address can follow a `name:` prefix.
 */
const maskAddresses = (text: string): string =>
  text.replace(ADDRESS_RUN, (run) => {
    let end = run.length;
    while (end > 0 && run.charAt(end - 1) === '.') end -= 1;
    const address = run.slice(0, end);
    const rest = run.slice(end);
    const whole = maskedAddress(address);
    if (whole !== null) return whole + rest;
    const colon = address.lastIndexOf(':');
    const tail = colon === -1 ? null : maskedAddress(address.slice(colon + 1));
    return tail === null ? run : address.slice(0, colon + 1) + tail + rest;
  });

/** Remove the values that identify a person or a session from text that stays readable. */
const scrubSecrets = (text: string): string =>
  maskAddresses(replaceEmails(text, () => 'x@example.invalid'))
    .replace(NONCE_OR_HASH, '$1-x')
    .replace(OPAQUE_VALUE, (value) => (/\d/.test(value) ? 'x'.repeat(value.length) : value));

/** The phrases that a check looks for in the text of a page. */
const KEPT_PHRASE =
  /\b(?:api reference|api docs|developer docs|rest api|graphql|add to cart|add to bag|buy now|shop now)\b|pricing/gi;

const maskRun = (text: string): string => 'x'.repeat(text.length);

/**
 * Replace the text of a page with one run of `x` of the same length, after the
 * white space collapses as it does in the scanner. Only a phrase that a check
 * looks for stays. One run takes less space in the repo than masked words.
 */
const maskPageText = (text: string): string => {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  let result = '';
  let last = 0;
  for (const match of collapsed.matchAll(KEPT_PHRASE)) {
    result += maskGap(collapsed.slice(last, match.index), last > 0, true) + match[0];
    last = match.index + match[0].length;
  }
  return result + maskGap(collapsed.slice(last), last > 0, false);
};

/**
 * Mask the text between two kept phrases. The character next to a phrase stays
 * when it is a space or a punctuation mark, so that the phrase stays a phrase.
 */
const maskGap = (gap: string, afterPhrase: boolean, beforePhrase: boolean): string => {
  let masked = '';
  for (let index = 0; index < gap.length; index += 1) {
    const character = gap.charAt(index);
    const isEdge = (afterPhrase && index === 0) || (beforePhrase && index === gap.length - 1);
    masked += isEdge && !/\w/.test(character) ? character : 'x';
  }
  return masked;
};

const KEPT_SEGMENTS: ReadonlySet<string> = new Set([
  ...Object.values(RESOURCE_PATHS).flatMap((path) => path.toLowerCase().split('/')),
  ...'robots.txt api docs checkout developer developers reference redoc api-reference api-docs'.split(
    ' ',
  ),
]);
const KEPT_SEGMENT_PATTERNS: readonly RegExp[] = [
  // A locale, such as `en` or `en-US`.
  /^[a-z]{2}(?:[-_][A-Za-z]{2,4})?$/,
  /^(?:about|contact)(?:[-_]us)?$/i,
  /^privacy(?:[-_](?:policy|notice|statement))?$/i,
  /^(?:openapi|swagger|graphql|graphiql)(?:\.(?:json|ya?ml))?$/i,
  /^honeyguide-(?:probe|missing)-[a-z0-9]+$/,
  /^[\w.-]*sitemap[\w.-]*$/i,
];
const FILE_EXTENSION = /\.[A-Za-z0-9]{1,5}$/;

const keepsSegment = (segment: string): boolean =>
  segment === '' ||
  KEPT_SEGMENTS.has(segment.toLowerCase()) ||
  KEPT_SEGMENT_PATTERNS.some((pattern) => pattern.test(segment));

/**
 * A mapper for the URLs of one recording. A path segment that can name a
 * person or an article becomes `x` with a number. One segment always gets the
 * same number, so two links to one page stay two links to one page.
 */
const createUrlMapper = (): UrlMapper => {
  const numbers = new Map<string, number>();
  const mapSegment = (segment: string): string => {
    if (keepsSegment(segment)) return segment;
    const lower = segment.toLowerCase();
    let number = numbers.get(segment);
    if (number === undefined) {
      number = numbers.size + 1;
      numbers.set(segment, number);
    }
    const terms = KEPT_TERMS.filter((term) => lower.includes(term));
    if (/\bapi\b/i.test(segment)) terms.push('api');
    const extension = FILE_EXTENSION.exec(segment)?.[0] ?? '';
    return [`x${number}`, ...terms].join('-') + extension;
  };
  const mapUrl: UrlMapper = (url, base) => {
    const parsed = new URL(url, base);
    if (!parsed.protocol.startsWith('http')) return `${parsed.protocol}x`;
    parsed.username = '';
    parsed.password = '';
    parsed.hash = '';
    parsed.pathname = parsed.pathname.split('/').map(mapSegment).join('/');
    for (const [name, value] of Array.from(parsed.searchParams)) {
      const isUrl = URL.canParse(value) && new URL(value).protocol.startsWith('http');
      parsed.searchParams.set(name, isUrl ? mapUrl(value) : value === '' ? '' : 'x');
    }
    return parsed.href;
  };
  return mapUrl;
};

/** Map a URL from site content, which can be a string that is no URL. */
const mapLoose = (mapUrl: UrlMapper, url: string, base: string): string => {
  if (url.startsWith('#')) return '#x';
  try {
    return mapUrl(url, base);
  } catch {
    return 'x';
  }
};

/** A URL in a text. A punctuation mark at its end is part of the sentence. */
const URL_IN_TEXT = /https?:\/\/[^\s)>\]"'`<]*[^\s)>\]"'`<.,;:!?]/g;

/** Mask a text document, and map each absolute URL in it. */
const sanitiseText = (text: string, base: string, mapUrl: UrlMapper): string => {
  let result = '';
  let last = 0;
  for (const match of text.matchAll(URL_IN_TEXT)) {
    result += maskText(text.slice(last, match.index)) + mapLoose(mapUrl, match[0], base);
    last = match.index + match[0].length;
  }
  return result + maskText(text.slice(last));
};

const WITHOUT_SCRIPTING = { scriptingEnabled: false } as const;
/** Elements of which the checks read no content. */
const EMPTIED_ELEMENTS: ReadonlySet<string> = new Set(['style', 'svg', 'template', 'iframe']);
const KEPT_IDS: ReadonlySet<string> = new Set(['root', 'app', '__next', '__nuxt', 'swagger-ui']);
const KEPT_ATTRIBUTES: ReadonlySet<string> = new Set([
  'lang',
  'role',
  'hidden',
  'datetime',
  'type',
  'rel',
  'name',
  'property',
  'http-equiv',
  'charset',
]);
const KEPT_META_NAMES: ReadonlySet<string> = new Set(['description', 'robots']);
const KEPT_META_PROPERTIES: ReadonlySet<string> = new Set([
  'og:image',
  'og:type',
  'og:updated_time',
  'article:modified_time',
]);
/** Scripts that a check reads: a WebMCP registration, or the MCP block of a storefront. */
const KEPT_SCRIPT = /modelContext|Shopify\.MCP/;
const KEPT_SCRIPT_SOURCE = /swagger-ui-bundle|captcha-delivery\.com/i;
const SCRIPT_REDIRECT = /location(?:\.href)?\s*=|location\.replace\s*\(/i;
const DATE_KEY = /date|time/i;

const isElement = (node: ChildNode): node is Element => 'tagName' in node;

const attributeOf = (element: Element, name: string): string | undefined =>
  element.attrs.find((attribute) => attribute.name === name)?.value;

const maskJsonLd = (value: unknown, key = ''): unknown => {
  if (typeof value === 'string') {
    if (key === '@type' || key === '@context') return value;
    return DATE_KEY.test(key) && !Number.isNaN(Date.parse(value)) ? value : maskRun(value);
  }
  if (Array.isArray(value)) return value.map((entry) => maskJsonLd(entry, key));
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([name, entry]) => [name, maskJsonLd(entry, name)]),
  );
};

const maskedJsonLd = (body: string): string => {
  try {
    return JSON.stringify(maskJsonLd(JSON.parse(body)));
  } catch {
    // A block that does not parse stays a block that does not parse.
    return body.trim() === '' ? '' : '{';
  }
};

/** The part of a script that a check reads. */
const keptScriptBody = (type: string, source: string | undefined, body: string): string => {
  if (type.includes('ld+json')) return maskedJsonLd(body);
  if (source !== undefined || body.trim() === '') return '';
  if (type.includes('mcp') || KEPT_SCRIPT.test(body)) return scrubSecrets(body);
  return SCRIPT_REDIRECT.test(body) ? 'location.replace("x")' : ';';
};

const sanitiseScript = (element: Element): void => {
  const type = (attributeOf(element, 'type') ?? '').toLowerCase();
  const source = attributeOf(element, 'src');
  const body = element.childNodes.map((node) => ('value' in node ? node.value : '')).join('');
  const kept = keptScriptBody(type, source, body);
  const keptSource =
    source !== undefined && KEPT_SCRIPT_SOURCE.test(source) ? scrubSecrets(source) : 'x.js';
  element.attrs = [
    ...(type === '' ? [] : [{ name: 'type', value: type }]),
    ...(source === undefined ? [] : [{ name: 'src', value: keptSource }]),
  ];
  element.childNodes = kept === '' ? [] : [{ nodeName: '#text', value: kept, parentNode: element }];
};

/** True for a `<meta>` or `<link>` element that a check reads. */
const keepsHeadElement = (element: Element): boolean => {
  if (element.tagName === 'link') {
    return (attributeOf(element, 'rel') ?? '').toLowerCase().split(/\s+/).includes('canonical');
  }
  const httpEquiv = (attributeOf(element, 'http-equiv') ?? '').toLowerCase();
  return (
    attributeOf(element, 'charset') !== undefined ||
    httpEquiv === 'refresh' ||
    KEPT_META_NAMES.has((attributeOf(element, 'name') ?? '').toLowerCase()) ||
    KEPT_META_PROPERTIES.has((attributeOf(element, 'property') ?? '').toLowerCase())
  );
};

type MapHref = (href: string) => string;

const metaContent = (element: Element, value: string): string => {
  if (attributeOf(element, 'http-equiv') !== undefined) return '0';
  const isDate = (attributeOf(element, 'property') ?? '').toLowerCase().endsWith('_time');
  const isRobots = (attributeOf(element, 'name') ?? '').toLowerCase() === 'robots';
  return isDate || isRobots ? value : maskRun(value);
};

/** The attributes of which a check reads the value. Null removes the attribute. */
const ATTRIBUTE_VALUES: Readonly<
  Record<string, (value: string, element: Element, mapHref: MapHref) => string | null>
> = {
  href: (value, _element, mapHref) => mapHref(value),
  alt: (value) => maskRun(value),
  id: (value) => (KEPT_IDS.has(value) ? value : null),
  style: (value) => (INLINE_HIDDEN.test(value) ? 'display:none' : null),
  content: (value, element) => metaContent(element, value),
};

const sanitiseAttribute = (
  element: Element,
  name: string,
  value: string,
  mapHref: MapHref,
): string | null => {
  const clean = Object.hasOwn(ATTRIBUTE_VALUES, name) ? ATTRIBUTE_VALUES[name] : undefined;
  if (clean !== undefined) return clean(value, element, mapHref);
  if (name.startsWith('tool')) return scrubSecrets(value);
  // The name of an anchor or of a form field can be the name of a person.
  if (name === 'name' && element.tagName !== 'meta') return null;
  return KEPT_ATTRIBUTES.has(name) ? value : null;
};

/** Sanitise one element. False removes the element from the page. */
const sanitiseElement = (element: Element, mapHref: MapHref): boolean => {
  const tag = element.tagName;
  if (tag === 'base') return false;
  if ((tag === 'meta' || tag === 'link') && !keepsHeadElement(element)) return false;
  if (tag === 'script') {
    sanitiseScript(element);
    return true;
  }
  if (EMPTIED_ELEMENTS.has(tag)) holderOf(element).childNodes = [];
  element.attrs = element.attrs.flatMap(({ name, value }) => {
    const kept = sanitiseAttribute(element, name, value, mapHref);
    return kept === null ? [] : [{ name, value: kept }];
  });
  return true;
};

/** The children of a node. Those of a `<template>` are in its `content`. */
const holderOf = (node: ParentNode): ParentNode => ('content' in node ? node.content : node);

interface Walk {
  readonly parent: ParentNode;
  /** A check compares the text of a link with words, so a link keeps its words. */
  readonly inLink: boolean;
}

/** Sanitise the children of one node, and give back the elements to walk next. */
const sanitiseChildren = ({ parent, inLink }: Walk, mapHref: MapHref): Walk[] => {
  const holder = holderOf(parent);
  const next: Walk[] = [];
  holder.childNodes = holder.childNodes.filter((node) => {
    if (node.nodeName === '#comment') return false;
    if ('value' in node) node.value = inLink ? maskText(node.value) : maskPageText(node.value);
    if (!isElement(node)) return true;
    if (!sanitiseElement(node, mapHref)) return false;
    if (node.tagName !== 'script') {
      next.push({ parent: node, inLink: inLink || node.tagName === 'a' });
    }
    return true;
  });
  return next;
};

const sanitiseHtml = (html: string, base: string, mapUrl: UrlMapper): string => {
  const document = parse(html, WITHOUT_SCRIPTING);
  const mapHref: MapHref = (href) => mapLoose(mapUrl, href, base);
  const pending: Walk[] = [{ parent: document, inLink: false }];
  for (let walk = pending.pop(); walk !== undefined; walk = pending.pop()) {
    pending.push(...sanitiseChildren(walk, mapHref));
  }
  return serialize(document, WITHOUT_SCRIPTING);
};

/** The text by which the scanner knows the challenge page of a bot-protection vendor. */
const CHALLENGE_MARKS = [
  'cf-browser-verification',
  '_cf_chl_opt',
  'Just a moment...',
  'Checking your browser',
  'cf-error-details',
  'AwsWafIntegration.saveReferrer',
  'AwsWafIntegration.checkForceRefresh',
  'captcha-delivery.com',
  'px-captcha',
  'Access denied | x used Cloudflare',
];

/** Sanitise a page, and keep the mark of a challenge page in it. */
const sanitisePage = (html: string, base: string, mapUrl: UrlMapper): string => {
  const clean = sanitiseHtml(html, base, mapUrl);
  if (!isChallengePage(html) || isChallengePage(clean)) return clean;
  const lower = html.toLowerCase();
  const mark =
    CHALLENGE_MARKS.find((candidate) => lower.includes(candidate.toLowerCase())) ??
    CHALLENGE_MARKS.at(-1);
  return `<!-- ${mark} -->${clean}`;
};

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

interface CleanBody {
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

const sanitiseBody = (raw: RawExchange, mapUrl: UrlMapper): CleanBody => {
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

/** The response headers that the scanner reads, with a value that holds no token. */
const KEPT_HEADERS: ReadonlySet<string> = new Set([
  'content-type',
  'vary',
  'strict-transport-security',
  'x-content-type-options',
  'x-frame-options',
  'referrer-policy',
  'x-robots-tag',
  'last-modified',
  'cf-mitigated',
  'x-amzn-waf-action',
]);
const CSP_HEADERS: ReadonlySet<string> = new Set([
  'content-security-policy',
  'content-security-policy-report-only',
]);
/** A source that names no host: a keyword, a scheme, or a wildcard. */
const CSP_GENERAL_SOURCE = /^(?:'[^']*'|[a-z][a-z0-9+.-]*:|(?:https?:\/\/)?\*(?::\*)?)$/i;

/** A keyword stays, a nonce or a hash loses its value, and a host becomes `x.example`. */
const cleanCspSource = (source: string): string => {
  if (!CSP_GENERAL_SOURCE.test(source)) return 'x.example';
  return source.replace(/^'(nonce|sha\d+)-.*'$/i, "'$1-x'");
};

/**
 * Keep each directive of a policy, and what its sources permit. The scanner
 * reads which directives restrict a resource, and not which hosts they name.
 */
const sanitiseCsp = (value: string): string =>
  value
    .split(',')
    .map((policy) =>
      [...parsePolicy(policy)]
        .map(([name, sources]) => [name, ...new Set(sources.map(cleanCspSource))].join(' '))
        .join('; '),
    )
    .join(', ');
/** Headers of which the scanner reads only that they exist. */
const PRESENCE_HEADERS: ReadonlySet<string> = new Set(['x-dd-b', 'x-px-blocked', 'x-payment-info']);
/** The cookies by which the scanner knows a block of a bot-protection vendor. */
const BLOCK_COOKIES: ReadonlySet<string> = new Set(['datadome', '_pxhd']);
const AKAMAI_SERVER = /Akamai(?:GHost|NetStorage)/i;

/** The headers of which the scanner reads a part of the value. Null removes the header. */
const HEADER_VALUES: Readonly<
  Record<string, (value: string, base: string, mapUrl: UrlMapper) => string | null>
> = {
  location: (value, base, mapUrl) => mapLoose(mapUrl, value, base),
  link: (value, base, mapUrl) => {
    const targets = apiDescriptionLinks(value, base, new Set());
    if (targets.length === 0) return null;
    return targets.map((url) => `<${mapUrl(url)}>; rel="service-desc"`).join(', ');
  },
  server: (value) => AKAMAI_SERVER.exec(value)?.[0] ?? null,
  'set-cookie': (value) => {
    const cookie = value.split('=', 1)[0]?.trim() ?? '';
    return BLOCK_COOKIES.has(cookie) ? `${cookie}=x` : null;
  },
};

const sanitiseHeader = (
  name: string,
  value: string,
  base: string,
  mapUrl: UrlMapper,
): string | null => {
  const clean = Object.hasOwn(HEADER_VALUES, name) ? HEADER_VALUES[name] : undefined;
  if (clean !== undefined) return clean(value, base, mapUrl);
  if (KEPT_HEADERS.has(name)) return value.replace(/charset=[^;\s]+/i, 'charset=utf-8');
  if (CSP_HEADERS.has(name)) return sanitiseCsp(value);
  return PRESENCE_HEADERS.has(name) ? 'x' : null;
};

const sanitiseHeaders = (raw: RawExchange, mapUrl: UrlMapper): Record<string, string> => {
  const headers: Record<string, string> = {};
  for (const [rawName, value] of raw.headers) {
    const name = rawName.toLowerCase();
    const clean = sanitiseHeader(name, value, raw.url, mapUrl);
    if (clean === null) continue;
    const earlier = headers[name];
    // One line for each `Set-Cookie`, and a comma between two values of another header.
    const separator = name === 'set-cookie' ? '\n' : ', ';
    headers[name] = earlier === undefined ? clean : `${earlier}${separator}${clean}`;
  }
  return headers;
};

/** Gives each distinct value one key, and keeps the value under that key. */
const createStore = <T>(
  prefix: string,
  encode: (text: string) => T,
): { readonly keyOf: (text: string) => string; readonly values: Record<string, T> } => {
  const keys = new Map<string, string>();
  const values: Record<string, T> = {};
  const keyOf = (text: string): string => {
    let key = keys.get(text);
    if (key === undefined) {
      key = `${prefix}${keys.size + 1}`;
      keys.set(text, key);
      values[key] = encode(text);
    }
    return key;
  };
  return { keyOf, values };
};

/** Make the recording of one site from the responses that the network gave. */
export const sanitiseRecording = (site: string, raw: readonly RawExchange[]): Recording => {
  const mapUrl = createUrlMapper();
  const headers = createStore('h', (text) => JSON.parse(text) as Record<string, string>);
  const bodies = createStore('b', encodeBody);
  const exchanges = raw.map((exchange): Exchange => {
    const answer = {
      request: requestKey(exchange.method, mapUrl(exchange.url), exchange.requestHeaders),
      status: exchange.status,
      headers: headers.keyOf(JSON.stringify(sanitiseHeaders(exchange, mapUrl))),
    };
    if (exchange.body === '') return answer;
    const { text, padTo } = sanitiseBody(exchange, mapUrl);
    return { ...answer, body: bodies.keyOf(text), ...(padTo === undefined ? {} : { padTo }) };
  });
  return { site, exchanges, headers: headers.values, bodies: bodies.values };
};
