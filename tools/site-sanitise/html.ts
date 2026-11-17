/** The HTML pages of a recording: the structure stays, the text and most attributes go. */
import { parse, serialize } from 'parse5';
import type { DefaultTreeAdapterMap } from 'parse5';

import { INLINE_HIDDEN } from '../../src/markup-hidden.js';
import { isChallengePage } from '../../src/readiness/bot-protection.js';
import { isRecord } from '../../src/validate.js';
import { maskPageText, maskRun, maskText, scrubSecrets } from './text.js';
import { mapLoose } from './urls.js';
import type { UrlMapper } from './urls.js';

type ParentNode = DefaultTreeAdapterMap['parentNode'];
type ChildNode = DefaultTreeAdapterMap['childNode'];
type Element = DefaultTreeAdapterMap['element'];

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
export const sanitisePage = (html: string, base: string, mapUrl: UrlMapper): string => {
  const clean = sanitiseHtml(html, base, mapUrl);
  if (!isChallengePage(html) || isChallengePage(clean)) return clean;
  const lower = html.toLowerCase();
  const mark =
    CHALLENGE_MARKS.find((candidate) => lower.includes(candidate.toLowerCase())) ??
    CHALLENGE_MARKS.at(-1);
  return `<!-- ${mark} -->${clean}`;
};
