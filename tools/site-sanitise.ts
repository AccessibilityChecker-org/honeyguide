/**
 * Makes a recording that the repo can hold: no personal data, no cookies, no
 * tokens, and small.
 *
 * A recorded page keeps what the checks measure: the structure, the length of
 * each text, the words that a check looks for, and each URL that the scanner
 * can request. All other text becomes `x`, and all other path segments of a
 * URL become a number.
 */
import { encodeBody, requestKey } from './site-recording.js';
import type { Exchange, RawExchange, Recording } from './site-recording.js';
import { sanitiseBody } from './site-sanitise/documents.js';
import { sanitiseHeaders } from './site-sanitise/headers.js';
import { createUrlMapper } from './site-sanitise/urls.js';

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
