/** The masks for text: the words that a check looks for stay, each other letter and digit goes. */
import { isIP } from 'node:net';

/** The words that a check looks for in the text of a page or of a link. */
const KEPT_WORDS: ReadonlySet<string> = new Set(
  (
    'api reference docs developer rest graphql openapi endpoint mcp add to cart bag buy now shop ' +
    'about us contact privacy policy notice statement pricing click here link this read more ' +
    'learn details view open continue go see sitemap llms txt'
  ).split(' '),
);

/** The terms that a check finds in the middle of a word or of a path segment. */
export const KEPT_TERMS = ['pricing', 'mcp', 'sitemap', 'llms', 'graphql', 'openapi', 'swagger'];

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
export const maskText = (text: string): string =>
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
export const scrubSecrets = (text: string): string =>
  maskAddresses(replaceEmails(text, () => 'x@example.invalid'))
    .replace(NONCE_OR_HASH, '$1-x')
    .replace(OPAQUE_VALUE, (value) => (/\d/.test(value) ? 'x'.repeat(value.length) : value));

/** The phrases that a check looks for in the text of a page. */
const KEPT_PHRASE =
  /\b(?:api reference|api docs|developer docs|rest api|graphql|add to cart|add to bag|buy now|shop now)\b|pricing/gi;

export const maskRun = (text: string): string => 'x'.repeat(text.length);

/**
 * Replace the text of a page with one run of `x` of the same length, after the
 * white space collapses as it does in the scanner. Only a phrase that a check
 * looks for stays. One run takes less space in the repo than masked words.
 */
export const maskPageText = (text: string): string => {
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
