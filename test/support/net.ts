/**
 * Test doubles for the network layer. They build real `Response` objects with real `ReadableStream`
 * bodies, because the tests are about a body that streams: byte accounting, a cancel at a cap, and
 * a `Content-Length` that is not trusted.
 */

import { HttpClient } from '../../src/net/http-client.js';
import type { FetchInit, HttpClientOptions } from '../../src/net/http-client.js';
import { UrlPolicy } from '../../src/net/url-policy.js';

export interface StubResponseSpec {
  readonly status?: number;
  readonly headers?: Record<string, string>;
  /** Body chunks, sent in order. Strings are encoded as UTF-8. */
  readonly chunks?: readonly (string | Uint8Array)[];
  /** Send chunks forever. Used to prove the reader is cancelled at the cap. */
  readonly infinite?: boolean;
  /** Throw instead of answering, simulating a transport failure. */
  readonly throws?: Error;
  /** Error the body stream after the chunks, simulating a connection reset mid-body. */
  readonly bodyError?: Error;
}

const encoder = new TextEncoder();

function toBytes(chunk: string | Uint8Array): Uint8Array {
  return typeof chunk === 'string' ? encoder.encode(chunk) : chunk;
}

export function stubResponse(spec: StubResponseSpec, url: string): Response {
  const chunks = (spec.chunks ?? []).map(toBytes);
  let index = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (spec.infinite === true) {
        controller.enqueue(encoder.encode('x'.repeat(1024)));
        return;
      }
      const next = chunks[index];
      index += 1;
      if (next !== undefined) controller.enqueue(next);
      else if (spec.bodyError === undefined) controller.close();
      else controller.error(spec.bodyError);
    },
  });
  const status = spec.status ?? 200;
  const body = status === 204 || status === 304 ? null : stream;
  const response = new Response(body, { status, headers: spec.headers ?? {} });
  Object.defineProperty(response, 'url', { value: url });
  return response;
}

export interface RecordedRequest {
  readonly url: string;
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly body: string | undefined;
  readonly redirect: string | undefined;
}

export interface StubFetch {
  readonly fetch: (input: string, init: FetchInit) => Promise<Response>;
  readonly requests: RecordedRequest[];
}

/**
 * A fetch stand-in driven by a routing function. The route receives the URL and the recorded
 * request, and returns a response spec; returning `undefined` produces a 404.
 */
export function stubFetch(
  route: (url: string, request: RecordedRequest) => StubResponseSpec | undefined,
): StubFetch {
  const requests: RecordedRequest[] = [];
  const fetch: StubFetch['fetch'] = async (input, init) => {
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(init.headers ?? {})) {
      headers[name.toLowerCase()] = value;
    }
    const request: RecordedRequest = {
      url: input,
      method: init.method ?? 'GET',
      headers,
      body: init.body,
      redirect: init.redirect,
    };
    requests.push(request);
    if (init.signal?.aborted === true) {
      const error = new Error('aborted');
      error.name = 'AbortError';
      throw error;
    }
    const spec = route(input, request) ?? { status: 404, chunks: ['not found'] };
    if (spec.throws !== undefined) throw spec.throws;
    return stubResponse(spec, input);
  };
  return { fetch, requests };
}

/** The address of each hostname that the table of `stubResolver` does not name. */
const PUBLIC_ADDRESS = '93.184.216.34';

/** A DNS resolver stand-in: a map of hostname to addresses. */
export function stubResolver(
  table: Readonly<Record<string, readonly string[]>>,
): (hostname: string) => Promise<readonly string[]> {
  return async (hostname: string) => {
    const answers = table[hostname.toLowerCase()];
    if (answers === undefined) return [PUBLIC_ADDRESS];
    if (answers.length === 0) throw new Error('ENOTFOUND');
    return answers;
  };
}

/** The options of `testClient`: a transport and a budget, and any option to replace a default. */
export type TestClientOptions = Partial<HttpClientOptions> &
  Pick<HttpClientOptions, 'fetchImpl' | 'budget'>;

/**
 * An HTTP client for tests. Each hostname resolves to a public address, the retry jitter is 0, and
 * a retry does not wait. The client defaults apply to each other option.
 */
export function testClient(options: TestClientOptions): HttpClient {
  return new HttpClient({
    policy: new UrlPolicy({ resolve: stubResolver({}) }),
    userAgent: 'honeyguide-test',
    random: () => 0,
    sleep: async () => undefined,
    ...options,
  });
}

/** A manually advanced clock, so deadlines can be tested without waiting. */
export class FakeClock {
  private current = 1_700_000_000_000;

  readonly now = (): number => this.current;

  advance(ms: number): void {
    this.current += ms;
  }
}

/** The request handler of `fetchWith`: the URL as text, and the request of the client. */
export type StubHandler = (url: string, init: FetchInit) => Response | Promise<Response>;

function plainHeaders(headers: RequestInit['headers']): Record<string, string> {
  if (headers === undefined) return {};
  return Object.fromEntries(headers instanceof Headers ? headers : Object.entries(headers));
}

/** A `fetch` for the `fetch` option of a scan, from a handler with the types of the client. */
export function fetchWith(handler: StubHandler): typeof fetch {
  return async (input, init = {}) =>
    handler(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, {
      headers: plainHeaders(init.headers),
      ...(init.method === undefined ? {} : { method: init.method }),
      ...(init.redirect === undefined ? {} : { redirect: init.redirect }),
      ...(init.signal == null ? {} : { signal: init.signal }),
      ...(typeof init.body === 'string' ? { body: init.body } : {}),
    });
}
