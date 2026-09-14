/**
 * A tolerant HTML tokenizer.
 *
 * The readiness checks measure real server HTML, which means the thing reading
 * it has to be a parser. Pattern matching is fine until it is not: `<a
 * href="x>y">` ends the tag early, `a < b` in prose looks like a tag open, a
 * `</div>` inside a JavaScript string looks like markup, and an unclosed quote
 * swallows the rest of the document. None of those are exotic on real sites,
 * and each one silently produces a wrong measurement rather than an error.
 *
 * This is a hand-written state machine modelled on the HTML Standard's
 * tokenization stage. It is not a conforming parser and does not try to be: it
 * implements the states that decide where a tag starts and ends, which is what
 * every signal Honeyguide extracts depends on. In particular it handles:
 *
 *   - quoted, single-quoted, unquoted and valueless attributes
 *   - `<` that does not begin a tag (emitted as text, as browsers do)
 *   - comments, bogus comments, doctypes and CDATA sections
 *   - raw-text elements (`script`, `style`, `textarea`, `title`, ...) whose
 *     contents are consumed verbatim, so markup inside a script string is text
 *   - end of input in any state, which discards the incomplete token instead of
 *     producing a corrupt one
 *
 * It never throws on malformed input. Garbage in produces fewer tokens, not an
 * exception and not a hang: every state advances the cursor.
 *
 * @see https://html.spec.whatwg.org/multipage/parsing.html#tokenization
 */

/** An attribute as written in the source. Names are lowercased; values are decoded. */
export interface Attribute {
  readonly name: string;
  readonly value: string;
}

export interface StartTagToken {
  readonly kind: 'startTag';
  /** Lowercased tag name. */
  readonly name: string;
  readonly attributes: readonly Attribute[];
  readonly selfClosing: boolean;
  /** Offset of the `<` in the source. */
  readonly start: number;
  /** Offset just past the `>` in the source. */
  readonly end: number;
}

export interface EndTagToken {
  readonly kind: 'endTag';
  readonly name: string;
  readonly start: number;
  readonly end: number;
}

export interface TextToken {
  readonly kind: 'text';
  /** Raw source text, entities not decoded (callers decode when they need to). */
  readonly text: string;
  readonly start: number;
  readonly end: number;
}

export interface CommentToken {
  readonly kind: 'comment';
  readonly text: string;
  readonly start: number;
  readonly end: number;
}

export type Token = StartTagToken | EndTagToken | TextToken | CommentToken;

/**
 * Elements whose content is text, never markup. A `<` inside one of these does
 * not open a tag, so `<script>if (a < b) {}</script>` is one text run rather
 * than a tag and a comparison.
 */
export const RAW_TEXT_ELEMENTS: ReadonlySet<string> = new Set([
  'script',
  'style',
  'textarea',
  'title',
  'xmp',
  'iframe',
  'noembed',
  'noframes',
  'plaintext',
]);

const WHITESPACE = new Set([' ', '\t', '\n', '\r', '\f']);

/**
 * The character at `index`, or the empty string past the end.
 *
 * Under `noUncheckedIndexedAccess` every string index is `string | undefined`.
 * Returning `''` for out of range keeps the state machine free of assertions
 * and of `undefined` checks on every read.
 */
function charAt(text: string, index: number): string {
  return text[index] ?? '';
}

function isWhitespace(char: string): boolean {
  return WHITESPACE.has(char);
}

function isAsciiAlpha(char: string): boolean {
  return (char >= 'a' && char <= 'z') || (char >= 'A' && char <= 'Z');
}

/**
 * Tokenize an HTML source string.
 *
 * @param html raw markup; any string is acceptable, including truncated or
 *             malformed documents.
 * @returns tokens in source order. Never throws.
 */
export function tokenize(html: string): Token[] {
  if (typeof html !== 'string' || html.length === 0) return [];

  const tokens: Token[] = [];
  const length = html.length;
  let pos = 0;
  let textStart = 0;

  const flushText = (until: number): void => {
    if (until > textStart) {
      tokens.push({
        kind: 'text',
        text: html.slice(textStart, until),
        start: textStart,
        end: until,
      });
    }
  };

  const source: Source = { html, tokens, flushText };

  while (pos < length) {
    const nextOpen = html.indexOf('<', pos);
    if (nextOpen === -1) break;

    const consumed = readMarkup(source, nextOpen);
    if (consumed === null) {
      // Not markup after all (`a < b`): the `<` stays part of the text run.
      pos = nextOpen + 1;
      continue;
    }
    pos = consumed;
    textStart = consumed;
  }

  flushText(length);
  return tokens;
}

/** One tokenizer pass: the source string and where its tokens go. */
interface Source {
  readonly html: string;
  readonly tokens: Token[];
  readonly flushText: (until: number) => void;
}

/**
 * Try to read one markup construct starting at `<`.
 *
 * @returns the offset just past the construct, or `null` when the `<` does not
 *          begin markup and should be treated as text.
 */
/**
 * Consume a construct the standard discards, emitting nothing.
 *
 * Returning null from `readMarkup` instead made the construct TEXT, so raw
 * markup reached `document.text` and counted towards
 * `server-rendered-content` — the heaviest check in the table. A 38-character
 * XML prolog was enough to move a page from `partial` to `pass`.
 */
function discardToClose(source: Source, start: number): number {
  source.flushText(start);
  const close = source.html.indexOf('>', start + 2);
  return close === -1 ? source.html.length : close + 1;
}

/** `<!-- … -->`, `<!doctype …>`, `<![CDATA[ … ]]>` or a bogus comment. */
function readBangConstruct(source: Source, start: number): number | null {
  const declaration = readDeclaration(source.html, start);
  if (declaration === null) return null;
  source.flushText(start);
  if (declaration.token !== null) source.tokens.push(declaration.token);
  return declaration.end;
}

function readMarkup(source: Source, start: number): number | null {
  const { html, tokens, flushText } = source;
  const next = html[start + 1];
  if (next === undefined) return null;

  if (next === '!') return readBangConstruct(source, start);

  if (next === '/') {
    const endTag = readEndTag(html, start);
    if (endTag !== null) {
      flushText(start);
      tokens.push(endTag);
      return endTag.end;
    }
    // `</>` and `<//>` have no tag name: the first is ignored outright, the
    // second is a bogus comment. Both are discarded.
    return discardToClose(source, start);
  }

  // `<?` is a parse error the standard consumes as a bogus comment, so a
  // browser renders nothing for `<?xml version="1.0"?>` or for PHP served
  // instead of executed.
  if (next === '?') return discardToClose(source, start);

  if (!isAsciiAlpha(next)) return null;

  const startTag = readStartTag(html, start);
  if (startTag === null) return null;
  if (startTag === TRUNCATED) {
    flushText(start);
    return html.length;
  }
  flushText(start);
  tokens.push(startTag);

  if (!startTag.selfClosing && RAW_TEXT_ELEMENTS.has(startTag.name)) {
    return readRawText(source, startTag);
  }
  return startTag.end;
}

/** `<!-- ... -->`, `<!doctype ...>`, `<![CDATA[ ... ]]>`, or a bogus comment. */
function readDeclaration(
  html: string,
  start: number,
): { token: CommentToken | null; end: number } | null {
  if (html.startsWith('<!--', start)) {
    const close = html.indexOf('-->', start + 4);
    // An unterminated comment runs to end of input, exactly as browsers treat it.
    const end = close === -1 ? html.length : close + 3;
    const text = html.slice(start + 4, close === -1 ? html.length : close);
    return { token: { kind: 'comment', text, start, end }, end };
  }

  if (html.startsWith('<![CDATA[', start)) {
    // A well-formed section ends at `]]>`, which is what it means inside SVG and
    // MathML and what an author writing one intends anywhere. With no `]]>` at
    // all, fall back to the HTML-content rule — a bogus comment ending at the
    // first `>` — rather than running to end of input: that swallowed the whole
    // remainder of a document a browser renders in full.
    const close = html.indexOf(']]>', start + 9);
    if (close !== -1) return { token: null, end: close + 3 };
    const bogusEnd = html.indexOf('>', start + 9);
    return { token: null, end: bogusEnd === -1 ? html.length : bogusEnd + 1 };
  }

  // Doctype or bogus comment: everything up to the next `>` is discarded.
  const close = html.indexOf('>', start + 2);
  return { token: null, end: close === -1 ? html.length : close + 1 };
}

function readEndTag(html: string, start: number): EndTagToken | null {
  let pos = start + 2;
  const nameStart = pos;
  // `/` ends the name, as the standard's end-tag-name state does: `</script/>`
  // closes the script, and reading the name as `script/` left the element open
  // and swallowed the rest of the document.
  while (pos < html.length && !isTagNameBoundary(charAt(html, pos))) {
    pos += 1;
  }
  const name = html.slice(nameStart, pos).toLowerCase();
  if (name === '') return null;

  // Skip any junk between the name and `>` (`</div foo="bar">`).
  const close = html.indexOf('>', pos);
  const end = close === -1 ? html.length : close + 1;
  return { kind: 'endTag', name, start, end };
}

/**
 * `TRUNCATED` means "this was a tag, and the input ended inside it".
 *
 * Distinct from `null`, which means "this `<` does not begin a tag at all and
 * belongs to the text". A browser DROPS a tag cut short at end of input and
 * renders nothing for it; treating it as text put the raw markup into
 * `document.text`, and a body truncated at `maxResponseBytes` is cut mid-tag
 * routinely, so this is an ordinary input rather than a hostile one.
 */
const TRUNCATED = Symbol('truncated start tag');

function readStartTag(html: string, start: number): StartTagToken | null | typeof TRUNCATED {
  let pos = start + 1;
  const nameStart = pos;
  while (pos < html.length && !isTagNameBoundary(charAt(html, pos))) pos += 1;
  const name = html.slice(nameStart, pos).toLowerCase();
  if (name === '') return null;

  const attributes: Attribute[] = [];
  for (;;) {
    const step = readAttribute(html, pos);
    if (step === null) return TRUNCATED;
    pos = step.end;
    if (step.attribute !== null) {
      if (step.attribute.name !== '') attributes.push(step.attribute);
      continue;
    }
    return { kind: 'startTag', name, attributes, selfClosing: step.selfClosing, start, end: pos };
  }
}

function isTagNameBoundary(char: string): boolean {
  return char === '' || isWhitespace(char) || char === '>' || char === '/';
}

interface AttributeStep {
  /** The attribute read, or null when the tag ended instead. */
  readonly attribute: Attribute | null;
  readonly selfClosing: boolean;
  /** Where to continue from. */
  readonly end: number;
}

/**
 * Read one attribute, or detect the end of the tag.
 *
 * @returns `null` when input ran out mid-tag, which discards the whole token
 *          rather than emitting a half-parsed one.
 */
function readAttribute(html: string, from: number): AttributeStep | null {
  const length = html.length;
  let pos = skipWhitespace(html, from);
  if (pos >= length) return null;

  const ending = readTagEnd(html, pos);
  if (ending !== null) return ending;

  const nameStart = pos;
  while (pos < length && !isAttributeNameBoundary(charAt(html, pos))) pos += 1;
  const name = html.slice(nameStart, pos).toLowerCase();
  if (name === '') {
    // No progress would be made otherwise; skip the offending character.
    return SKIP_ONE(pos);
  }

  pos = skipWhitespace(html, pos);
  if (charAt(html, pos) !== '=') {
    return { attribute: { name, value: '' }, selfClosing: false, end: pos };
  }

  pos = skipWhitespace(html, pos + 1);
  const value = readAttributeValue(html, pos);
  if (value === null) return null; // unterminated quote at end of input
  return {
    attribute: { name, value: decodeEntities(value.text) },
    selfClosing: false,
    end: value.end,
  };
}

/** A placeholder step that consumes one character and contributes no attribute. */
const SKIP_ONE = (pos: number): AttributeStep => ({
  attribute: { name: '', value: '' },
  selfClosing: false,
  end: pos + 1,
});

/** `>`, `/>`, or a stray slash between attributes. Null when the tag continues. */
function readTagEnd(html: string, pos: number): AttributeStep | null {
  const char = charAt(html, pos);
  if (char === '>') return { attribute: null, selfClosing: false, end: pos + 1 };
  if (char !== '/') return null;
  if (charAt(html, pos + 1) === '>') {
    return { attribute: null, selfClosing: true, end: pos + 2 };
  }
  return SKIP_ONE(pos);
}

function skipWhitespace(html: string, from: number): number {
  let pos = from;
  while (pos < html.length && isWhitespace(charAt(html, pos))) pos += 1;
  return pos;
}

function isAttributeNameBoundary(char: string): boolean {
  return char === '' || isWhitespace(char) || char === '=' || char === '>' || char === '/';
}

function readAttributeValue(html: string, start: number): { text: string; end: number } | null {
  const quote = html[start];
  if (quote === '"' || quote === "'") {
    const close = html.indexOf(quote, start + 1);
    // An unterminated quoted value means the document is truncated. Dropping the
    // tag is safer than swallowing the rest of the document into one attribute.
    if (close === -1) return null;
    return { text: html.slice(start + 1, close), end: close + 1 };
  }
  let pos = start;
  while (pos < html.length && !isWhitespace(charAt(html, pos)) && charAt(html, pos) !== '>') {
    pos += 1;
  }
  return { text: html.slice(start, pos), end: pos };
}

/**
 * Consume a raw-text element's contents up to its matching end tag. Only a
 * genuine `</name` followed by whitespace, `/` or `>` closes it, so `"</scriptx>"`
 * inside a script body does not.
 */
function readRawText(source: Source, startTag: StartTagToken): number {
  const { html, tokens } = source;
  const closerLength = startTag.name.length + 2;
  let searchFrom = startTag.end;

  for (;;) {
    const candidate = indexOfEndTag(html, startTag.name, searchFrom);
    if (candidate === -1) {
      // Unterminated raw text: the rest of the document is its content.
      if (html.length > startTag.end) {
        tokens.push({
          kind: 'text',
          text: html.slice(startTag.end),
          start: startTag.end,
          end: html.length,
        });
      }
      return html.length;
    }
    const after = html[candidate + closerLength];
    if (after === undefined || after === '>' || after === '/' || isWhitespace(after)) {
      if (candidate > startTag.end) {
        tokens.push({
          kind: 'text',
          text: html.slice(startTag.end, candidate),
          start: startTag.end,
          end: candidate,
        });
      }
      const endTag = readEndTag(html, candidate);
      if (endTag === null) return candidate + closerLength;
      tokens.push(endTag);
      return endTag.end;
    }
    searchFrom = candidate + closerLength;
  }
}

/**
 * The next `</name` at or after `from`, matched without regard to case.
 *
 * Deliberately not done by searching a lowercased copy of the document.
 * `toLowerCase` is not length-preserving — U+0130, an ordinary letter in
 * Turkish, becomes two code units — so an index into the lowered copy does not
 * address the same character in the original. One such letter before a
 * `<script>` shifted every offset after it by one, and the JSON-LD block came
 * back with a trailing `</` and stopped parsing. Lowercasing per element was
 * also quadratic. This scans only between the start tag and its end tag, and
 * those runs do not overlap, so the whole document still costs O(n).
 */
function indexOfEndTag(html: string, lowerName: string, from: number): number {
  let at = from;
  for (;;) {
    at = html.indexOf('</', at);
    if (at === -1 || at + 2 + lowerName.length > html.length) return -1;
    if (matchesNameIgnoringCase(html, at + 2, lowerName)) return at;
    at += 2;
  }
}

/** Compare against an ASCII-lowercase tag name, one character at a time. */
function matchesNameIgnoringCase(html: string, start: number, lowerName: string): boolean {
  for (let index = 0; index < lowerName.length; index += 1) {
    if (charAt(html, start + index).toLowerCase() !== lowerName[index]) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Character references
// ---------------------------------------------------------------------------

/**
 * The named references that actually occur in the signals Honeyguide measures
 * (titles, link text, alt text, meta descriptions). The full HTML5 table has
 * about 2,200 entries and carrying it would dwarf this file for no measurable
 * gain: an unrecognised reference is left verbatim, which is visible in
 * evidence strings rather than silently deleted.
 */
const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  copy: '©',
  reg: '®',
  trade: '™',
  hellip: '…',
  mdash: '—',
  ndash: '–',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  bull: '•',
  middot: '·',
  deg: '°',
  euro: '€',
  pound: '£',
  yen: '¥',
  cent: '¢',
  sect: '§',
  para: '¶',
  laquo: '«',
  raquo: '»',
  times: '×',
  divide: '÷',
  plusmn: '±',
  frac12: '½',
  frac14: '¼',
  szlig: 'ß',
  auml: 'ä',
  ouml: 'ö',
  uuml: 'ü',
  eacute: 'é',
  egrave: 'è',
  agrave: 'à',
  ccedil: 'ç',
  ntilde: 'ñ',
  shy: '­',
  ensp: ' ',
  emsp: ' ',
  thinsp: ' ',
  zwnj: '‌',
  zwj: '‍',

  // HTML named references are case-SENSITIVE, so these cannot be folded into
  // the entries above. `&Uuml;` is U+00DC and `&uuml;` is U+00FC: different
  // characters, not the same one spelled loudly. The all-caps ASCII forms are
  // the legacy aliases HTML really does define alongside their lowercase twins.
  AMP: '&',
  LT: '<',
  GT: '>',
  QUOT: '"',
  COPY: '©',
  REG: '®',
  TRADE: '™',
  Auml: 'Ä',
  Ouml: 'Ö',
  Uuml: 'Ü',
  Eacute: 'É',
  Egrave: 'È',
  Agrave: 'À',
  Ccedil: 'Ç',
  Ntilde: 'Ñ',
};

const CHARACTER_REFERENCE = /&(#[Xx][0-9A-Fa-f]+|#\d+|[A-Za-z][A-Za-z0-9]{1,31});/g;

/**
 * The numeric references HTML remaps rather than taking at face value.
 *
 * Code points 0x80-0x9F are C1 controls, and no author ever meant one. Legacy
 * tools emitted them for the windows-1252 characters at the same byte values,
 * so the HTML Standard's "numeric character reference end state" substitutes
 * those. `&#147;` is a left double quote in every real document; passing it
 * through put an invisible control character into titles and evidence strings.
 *
 * @see https://html.spec.whatwg.org/multipage/parsing.html#numeric-character-reference-end-state
 */
const WINDOWS_1252: Readonly<Record<number, number>> = {
  0x80: 0x20ac,
  0x82: 0x201a,
  0x83: 0x0192,
  0x84: 0x201e,
  0x85: 0x2026,
  0x86: 0x2020,
  0x87: 0x2021,
  0x88: 0x02c6,
  0x89: 0x2030,
  0x8a: 0x0160,
  0x8b: 0x2039,
  0x8c: 0x0152,
  0x8e: 0x017d,
  0x91: 0x2018,
  0x92: 0x2019,
  0x93: 0x201c,
  0x94: 0x201d,
  0x95: 0x2022,
  0x96: 0x2013,
  0x97: 0x2014,
  0x98: 0x02dc,
  0x99: 0x2122,
  0x9a: 0x0161,
  0x9b: 0x203a,
  0x9c: 0x0153,
  0x9e: 0x017e,
  0x9f: 0x0178,
};

const REPLACEMENT_CHARACTER = '\uFFFD';

/** The code point a numeric reference denotes, after the standard's remapping. */
function decodeNumericReference(body: string): string | null {
  const isHex = body[1] === 'x' || body[1] === 'X';
  const digits = isHex ? body.slice(2) : body.slice(1);
  const code = Number.parseInt(digits, isHex ? 16 : 10);
  if (!Number.isFinite(code)) return null;

  const remapped = WINDOWS_1252[code];
  if (remapped !== undefined) return String.fromCodePoint(remapped);

  // Null, out of range, and lone surrogates are all errors the standard
  // resolves to U+FFFD. Emitting a lone surrogate would put an unpaired code
  // unit into strings that are later serialised as JSON.
  const isSurrogate = code >= 0xd800 && code <= 0xdfff;
  if (code === 0 || code > 0x10ffff || isSurrogate) return REPLACEMENT_CHARACTER;

  try {
    return String.fromCodePoint(code);
  } catch {
    return null;
  }
}

/** Decode the character references in a text run. Unknown references are kept as written. */
export function decodeEntities(text: string): string {
  if (!text.includes('&')) return text;
  return text.replace(CHARACTER_REFERENCE, (whole, body: string) => {
    if (body.startsWith('#')) return decodeNumericReference(body) ?? whole;
    return NAMED_ENTITIES[body] ?? whole;
  });
}
