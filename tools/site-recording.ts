/**
 * The recorded HTTP responses of one site of the site list, and a `fetch` that
 * answers from them. A scan with that `fetch` sends no request.
 */
import { gunzipSync, gzipSync } from 'node:zlib';

import { DEFAULT_USER_AGENT, PROBE_USER_AGENTS, checkReadiness } from '../src/readiness/index.js';
import { resultOf } from './site-list.js';
import type { SiteResult } from './site-list.js';

export interface Exchange {
  /** The method, the URL and the headers that select a variant of the response. */
  readonly request: string;
  readonly status: number;
  /** The key of the response headers in `headers`. */
  readonly headers: string;
  /** The key of the body in `bodies`. A response with no body has no key. */
  readonly body?: string;
  /** The size in bytes of a body that the byte cap of the scanner cut. */
  readonly padTo?: number;
}

export interface Recording {
  readonly site: string;
  readonly exchanges: readonly Exchange[];
  /** Each distinct set of response headers once. */
  readonly headers: Readonly<Record<string, Readonly<Record<string, string>>>>;
  /** Each distinct body once, as gzip data in base64. */
  readonly bodies: Readonly<Record<string, string>>;
}

/** One response as the network gave it, before `sanitiseRecording` cleans it. */
export interface RawExchange {
  readonly method: string;
  readonly url: string;
  readonly requestHeaders: Readonly<Record<string, string>>;
  readonly status: number;
  readonly headers: readonly (readonly [string, string])[];
  readonly body: string;
  /** The size of the body in bytes, when the recorder stopped at its byte cap. */
  readonly cutAt?: number;
}

/** The scanner puts the time in the path of these two requests. */
const PROBE_PATH = /\/honeyguide-(probe|missing)-[a-z0-9]+/;

const variantOf = (headers: Readonly<Record<string, string>>): string => {
  const accept = headers['accept'];
  const userAgent = headers['user-agent'];
  const agent =
    userAgent === undefined || userAgent === DEFAULT_USER_AGENT
      ? undefined
      : (PROBE_USER_AGENTS.find(([, value]) => value === userAgent)?.[0] ?? 'another user agent');
  return [
    accept === undefined ? '' : ` accept=${accept}`,
    agent === undefined ? '' : ` as=${agent}`,
  ].join('');
};

/** The key of a request: two requests with one key get the same recorded response. */
export const requestKey = (
  method: string,
  url: string,
  headers: Readonly<Record<string, string>>,
): string => {
  const parsed = new URL(url);
  parsed.hash = '';
  return `${method} ${parsed.href.replace(PROBE_PATH, '/honeyguide-$1-0')}${variantOf(headers)}`;
};

export const encodeBody = (text: string): string =>
  gzipSync(Buffer.from(text, 'utf8'), { level: 9 }).toString('base64');

export const decodeBody = (encoded: string): string =>
  gunzipSync(Buffer.from(encoded, 'base64')).toString('utf8');

const NULL_BODY_STATUSES: ReadonlySet<number> = new Set([204, 205, 304]);

const bodyOf = (recording: Recording, exchange: Exchange): string | null => {
  if (NULL_BODY_STATUSES.has(exchange.status)) return null;
  const encoded = exchange.body === undefined ? undefined : recording.bodies[exchange.body];
  const text = encoded === undefined ? '' : decodeBody(encoded);
  const missing = (exchange.padTo ?? 0) - Buffer.byteLength(text);
  return missing > 0 ? text + ' '.repeat(missing) : text;
};

const lowerCaseHeaders = (init: RequestInit): Record<string, string> => {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries((init.headers ?? {}) as Record<string, string>)) {
    headers[name.toLowerCase()] = value;
  }
  return headers;
};

/** One byte more than the largest body that a scan reads, so that a larger body counts as cut. */
const RECORD_CAP = 2 * 1024 * 1024 + 1;

const decoderFor = (response: Response): TextDecoder => {
  const charset = /charset=([^;\s]+)/i.exec(response.headers.get('content-type') ?? '')?.[1];
  try {
    return new TextDecoder(charset ?? 'utf-8');
  } catch {
    return new TextDecoder();
  }
};

/** Read a body up to the cap, and decode it with the charset of the response. */
const readBody = async (response: Response): Promise<{ body: string; cut: boolean }> => {
  const reader = response.body?.getReader();
  if (reader === undefined) return { body: '', cut: false };
  const decoder = decoderFor(response);
  let body = '';
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return { body: body + decoder.decode(), cut: false };
    const room = RECORD_CAP - bytes;
    if (value.byteLength > room) {
      await reader.cancel();
      return { body: body + decoder.decode(value.subarray(0, room)), cut: true };
    }
    bytes += value.byteLength;
    body += decoder.decode(value, { stream: true });
  }
};

/**
 * A `fetch` that sends each request with `send`, and adds a copy of each
 * response to `recorded`. Wait for each promise in `recorded` after the scan.
 */
export const recordingFetch = (
  send: (url: string, init: RequestInit) => Promise<Response>,
  recorded: Promise<RawExchange>[],
): typeof fetch => {
  const record = async (url: string, init: RequestInit = {}): Promise<Response> => {
    const response = await send(url, init);
    const copy = response.clone();
    recorded.push(
      readBody(copy)
        // A body that stops before its end gives the scanner no body.
        .catch(() => ({ body: '', cut: false }))
        .then(({ body, cut }) => ({
          method: init.method ?? 'GET',
          url,
          requestHeaders: lowerCaseHeaders(init),
          status: response.status,
          headers: [...response.headers],
          body,
          ...(cut ? { cutAt: RECORD_CAP } : {}),
        })),
    );
    return response;
  };
  return record as typeof fetch;
};

/**
 * A `fetch` that answers from a recording. A request that the recording does
 * not have rejects, as a request does when the network fails.
 */
export const replayFetch = (recording: Recording): typeof fetch => {
  const queues = new Map<string, Exchange[]>();
  for (const exchange of recording.exchanges) {
    const queue = queues.get(exchange.request);
    if (queue === undefined) queues.set(exchange.request, [exchange]);
    else queue.push(exchange);
  }
  const answer = (url: string, init: RequestInit = {}): Promise<Response> => {
    const key = requestKey(init.method ?? 'GET', url, lowerCaseHeaders(init));
    const queue = queues.get(key);
    // A second request with one key gets the next response, and the last one stays.
    const exchange = queue !== undefined && queue.length > 1 ? queue.shift() : queue?.[0];
    if (exchange === undefined) {
      return Promise.reject(new Error(`the recording has no response for ${key}`));
    }
    const headers = new Headers();
    for (const [name, value] of Object.entries(recording.headers[exchange.headers] ?? {})) {
      for (const line of value.split('\n')) headers.append(name, line);
    }
    const response = new Response(bodyOf(recording, exchange), {
      status: exchange.status,
      headers,
    });
    Object.defineProperty(response, 'url', { value: url });
    return Promise.resolve(response);
  };
  return answer as typeof fetch;
};

/** A public address for each host name, so that the URL policy sends no DNS query. */
const resolveToPublicAddress = (): Promise<readonly string[]> => Promise.resolve(['93.184.216.34']);

/** Scan the recorded responses of one site. The scan sends no request. */
export const replaySite = (recording: Recording): Promise<SiteResult> =>
  resultOf(() =>
    checkReadiness(recording.site, {
      fetch: replayFetch(recording),
      resolveDns: resolveToPublicAddress,
    }),
  );
