/** The URLs of a recording: each path segment that can name a person becomes a number. */
import { RESOURCE_PATHS } from '../../src/readiness/scan-types.js';
import { KEPT_TERMS, maskText } from './text.js';

export type UrlMapper = (url: string, base?: string) => string;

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
export const createUrlMapper = (): UrlMapper => {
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
export const mapLoose = (mapUrl: UrlMapper, url: string, base: string): string => {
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
export const sanitiseText = (text: string, base: string, mapUrl: UrlMapper): string => {
  let result = '';
  let last = 0;
  for (const match of text.matchAll(URL_IN_TEXT)) {
    result += maskText(text.slice(last, match.index)) + mapLoose(mapUrl, match[0], base);
    last = match.index + match[0].length;
  }
  return result + maskText(text.slice(last));
};
