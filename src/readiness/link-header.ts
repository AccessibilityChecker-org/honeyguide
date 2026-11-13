/**
 * RFC 8288 `Link` header parsing, and the API descriptions a homepage links to.
 *
 * The header is site-controlled text, so the parser reads it in one linear
 * pass. A malformed link is skipped, and the links after it still count.
 */

export interface LinkValue {
  /** The URI-Reference between the angle brackets, not yet resolved. */
  readonly target: string;
  /** Relation types from the first `rel` parameter, lowercased. */
  readonly rels: readonly string[];
  /** Parameters by lowercased name. Only the first occurrence of a name counts. */
  readonly params: ReadonlyMap<string, string>;
}

/**
 * Relation types that name a description of the service (RFC 8631) or of the
 * resource (POWDER `describedby`). An OpenAPI document is published under both.
 */
const API_DESCRIPTION_RELS: ReadonlySet<string> = new Set(['service-desc', 'describedby']);

/** Link targets fetched per scan. The header is site-controlled, so its length is no bound. */
const MAX_API_DESCRIPTION_LINKS = 3;

const WHITESPACE: ReadonlySet<string> = new Set([' ', '\t']);

class Cursor {
  private index = 0;

  constructor(private readonly text: string) {}

  atEnd(): boolean {
    return this.index >= this.text.length;
  }

  peek(): string {
    return this.text.charAt(this.index);
  }

  /** Move past `char` when it is the next character. */
  consume(char: string): boolean {
    if (this.peek() !== char) return false;
    this.index += 1;
    return true;
  }

  skipWhitespace(): void {
    while (WHITESPACE.has(this.peek())) this.index += 1;
  }

  /** Characters up to the first one in `stops`, or to the end. */
  readUntil(stops: ReadonlySet<string>): string {
    const start = this.index;
    while (!this.atEnd() && !stops.has(this.peek())) this.index += 1;
    return this.text.slice(start, this.index);
  }

  /** A quoted-string body after its opening quote, with quoted pairs unescaped. */
  readQuoted(): string {
    let value = '';
    while (!this.atEnd()) {
      const char = this.peek();
      this.index += 1;
      if (char === '"') return value;
      if (char === '\\' && !this.atEnd()) {
        value += this.peek();
        this.index += 1;
      } else {
        value += char;
      }
    }
    return value;
  }

  /** Move past the next comma that is outside a quoted string. */
  skipToNextLink(): void {
    while (!this.atEnd()) {
      const char = this.peek();
      this.index += 1;
      if (char === ',') return;
      if (char === '"') this.readQuoted();
    }
  }
}

const TARGET_END: ReadonlySet<string> = new Set(['>']);
const NAME_END: ReadonlySet<string> = new Set(['=', ';', ',', ' ', '\t']);
const TOKEN_END: ReadonlySet<string> = new Set([';', ',', ' ', '\t']);

/** One parameter after its `;`, or null when the name is empty. */
function readParam(cursor: Cursor): readonly [string, string] | null {
  cursor.skipWhitespace();
  const name = cursor.readUntil(NAME_END).toLowerCase();
  cursor.skipWhitespace();
  let value = '';
  if (cursor.consume('=')) {
    cursor.skipWhitespace();
    value = cursor.consume('"') ? cursor.readQuoted() : cursor.readUntil(TOKEN_END);
  }
  return name === '' ? null : [name, value];
}

/** The parameters after a target, up to the comma that ends the link. Null when malformed. */
function readParams(cursor: Cursor): Map<string, string> | null {
  const params = new Map<string, string>();
  for (;;) {
    cursor.skipWhitespace();
    if (cursor.atEnd() || cursor.peek() === ',') return params;
    if (!cursor.consume(';')) return null;
    const param = readParam(cursor);
    // RFC 8288 section 3.3: occurrences of `rel` after the first are ignored,
    // and the same rule keeps every other parameter unambiguous.
    if (param !== null && !params.has(param[0])) params.set(param[0], param[1]);
  }
}

/** Parse a `Link` header value into its links, in order. Never throws. */
export function parseLinkHeader(header: string): LinkValue[] {
  const links: LinkValue[] = [];
  const cursor = new Cursor(header);
  while (!cursor.atEnd()) {
    cursor.skipWhitespace();
    if (!cursor.consume('<')) {
      cursor.skipToNextLink();
      continue;
    }
    const target = cursor.readUntil(TARGET_END);
    // No closing bracket: the rest of the header is one unreadable target.
    if (!cursor.consume('>')) break;
    const params = readParams(cursor);
    if (params === null) {
      cursor.skipToNextLink();
      continue;
    }
    const rels = (params.get('rel') ?? '')
      .toLowerCase()
      .split(/[ \t]+/)
      .filter((rel) => rel !== '');
    links.push({ target: target.trim(), rels, params });
  }
  return links;
}

/**
 * Absolute http(s) URLs of the API descriptions a `Link` header names, in
 * header order, without duplicates and at most `MAX_API_DESCRIPTION_LINKS` of
 * them. A URL in `skip` is left out and does not count toward the limit.
 *
 * A target on another origin is kept, because the site declared it.
 */
export function apiDescriptionLinks(
  header: string | undefined,
  base: string,
  skip: ReadonlySet<string>,
): string[] {
  if (header === undefined) return [];
  const urls: string[] = [];
  for (const link of parseLinkHeader(header)) {
    if (urls.length >= MAX_API_DESCRIPTION_LINKS) break;
    if (!link.rels.some((rel) => API_DESCRIPTION_RELS.has(rel))) continue;
    const url = resolveHttpUrl(link.target, base);
    if (url !== null && !skip.has(url) && !urls.includes(url)) urls.push(url);
  }
  return urls;
}

function resolveHttpUrl(target: string, base: string): string | null {
  try {
    const url = new URL(target, base);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    url.hash = '';
    return url.toString();
  } catch {
    return null;
  }
}
