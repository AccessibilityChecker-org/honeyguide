/**
 * The one outbound HTTP path of the readiness scanner. The URL policy validates each redirect hop,
 * the client stops a body at its byte cap, and each request uses the scan budget. A failed request
 * is a value, not an exception.
 */

import { errorMessage, isHoneyguideError } from '../errors.js';
import { DEFAULT_MAX_RESPONSE_BYTES, DEFAULT_TIMEOUT_MS } from '../readiness/limits.js';
import type { ScanBudget } from './budget.js';
import type { UrlPolicy } from './url-policy.js';
import { UrlRefusedError } from '../errors.js';

/**
 * The request of the client. Narrower than `RequestInit`, so the `fetch` of the platform and the
 * `fetch` of undici both accept it.
 */
export interface FetchInit {
  readonly method?: string;
  readonly headers?: Record<string, string>;
  readonly redirect?: 'manual' | 'follow' | 'error';
  readonly signal?: AbortSignal;
  readonly body?: string;
}

/** One read of a response body. */
export interface BodyChunk {
  readonly done: boolean;
  readonly value?: Uint8Array | undefined;
}

/** The reader of a response body. */
export interface BodyReader {
  read(): Promise<BodyChunk>;
  cancel(): Promise<void>;
  releaseLock(): void;
}

/** The part of a response that the client reads. The platform and undici both give it. */
export interface FetchResponse {
  readonly status: number;
  readonly url: string;
  readonly headers: { forEach(callback: (value: string, name: string) => void): void };
  readonly body: { getReader(): BodyReader; cancel(): Promise<void> } | null;
  text(): Promise<string>;
}

export type FetchLike = (input: string, init: FetchInit) => Promise<FetchResponse>;

class ResponseHeaders {
  private readonly entries: ReadonlyMap<string, string>;

  constructor(source: Iterable<readonly [string, string]> = []) {
    const map = new Map<string, string>();
    for (const [name, value] of source) {
      const key = name.toLowerCase();
      // `Headers` gives each `Set-Cookie` as its own entry, so the values go on separate lines.
      const earlier = key === 'set-cookie' ? map.get(key) : undefined;
      map.set(key, earlier === undefined ? value : `${earlier}\n${value}`);
    }
    this.entries = map;
  }

  static fromResponse(response: FetchResponse): ResponseHeaders {
    const collected: [string, string][] = [];
    try {
      response.headers.forEach((value, name) => collected.push([name, value]));
    } catch {
      // A fetch stand-in can have headers that do not iterate.
    }
    return new ResponseHeaders(collected);
  }

  get(name: string): string | undefined {
    return this.entries.get(name.toLowerCase());
  }

  has(name: string): boolean {
    return this.entries.has(name.toLowerCase());
  }

  /** The value of a header, or the empty string. */
  text(name: string): string {
    return this.get(name) ?? '';
  }

  toObject(): Record<string, string> {
    return Object.fromEntries(this.entries);
  }
}

export type FailureKind =
  | 'refused'
  | 'network'
  | 'timeout'
  | 'budget'
  | 'aborted'
  | 'circuit-open'
  | 'rate-limited';

/**
 * The failure kinds whose response says nothing about the site, as a record so a new kind needs a
 * decision. `network` and `timeout` are evidence. `rate-limited` is not: a 429 says nothing about
 * the resource.
 */
const NO_EVIDENCE_FAILURE_KINDS = {
  budget: true,
  aborted: true,
  'circuit-open': true,
  refused: true,
  'rate-limited': true,
  network: false,
  timeout: false,
} as const satisfies Record<FailureKind, boolean>;

/** True when a check must not grade the response. */
export function carriesNoEvidence(failure: RequestFailure | null): boolean {
  return failure !== null && NO_EVIDENCE_FAILURE_KINDS[failure.kind];
}

export interface RequestFailure {
  readonly kind: FailureKind;
  readonly message: string;
  /** Present for `refused`: the stable reason slug of the URL policy. */
  readonly reason?: string;
}

export interface HttpResponse {
  readonly requestedUrl: string;
  /** The URL that answered, after redirects. */
  readonly url: string;
  /** The HTTP status, or 0 when no HTTP response came. A `rate-limited` failure keeps its 429. */
  readonly status: number;
  readonly ok: boolean;
  readonly headers: ResponseHeaders;
  /** The decoded body. Empty for HEAD and for failures. */
  readonly body: string;
  readonly byteLength: number;
  /** True when the body reached its size cap and was cut. */
  readonly truncated: boolean;
  readonly redirectChain: readonly string[];
  /** Not null when the client got no usable HTTP response. */
  readonly failure: RequestFailure | null;
}

export interface RequestOptions {
  readonly method?: 'GET' | 'HEAD' | 'POST';
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
  /** The byte cap of this response. Defaults to the `defaultMaxBytes` of the client. */
  readonly maxBytes?: number;
  readonly noRetry?: boolean;
  /** Restrict this request and its redirects to these origins: a 307 carries the body with it. */
  readonly allowedOrigins?: readonly string[];
}

export interface HttpClientOptions {
  readonly fetchImpl: FetchLike;
  readonly policy: UrlPolicy;
  readonly budget: ScanBudget;
  readonly userAgent: string;
  readonly requestTimeoutMs?: number;
  readonly maxConcurrent?: number;
  readonly maxRedirects?: number;
  readonly maxRetries?: number;
  readonly defaultMaxBytes?: number;
  /** The number of consecutive transport failures before the client abandons an origin. */
  readonly circuitBreakerThreshold?: number;
  readonly random?: () => number;
  /** A sleep function for tests. It must resolve early when `signal` aborts. */
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  /** A clock for `Retry-After` dates. */
  readonly now?: () => number;
}

const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);
const RETRYABLE_STATUSES: ReadonlySet<number> = new Set([502, 503, 504]);
const RETRY_BASE_DELAY_MS = 200;
const RETRY_MAX_DELAY_MS = 2_000;
const TOO_MANY_REQUESTS = 429;
/** The longest `Retry-After` wait that gets a retry, so one resource cannot hold the scan. */
const RETRY_AFTER_MAX_MS = 5_000;

export class HttpClient {
  private readonly options: Required<Omit<HttpClientOptions, 'fetchImpl' | 'policy' | 'budget'>> &
    Pick<HttpClientOptions, 'fetchImpl' | 'policy' | 'budget'>;
  private readonly gate: ConcurrencyGate;
  private readonly breaker = new Map<string, number>();
  private readonly abandonedOrigins = new Set<string>();
  private rateLimitedCount = 0;

  constructor(options: HttpClientOptions) {
    this.options = {
      ...options,
      requestTimeoutMs: options.requestTimeoutMs ?? DEFAULT_TIMEOUT_MS,
      maxConcurrent: options.maxConcurrent ?? 6,
      maxRedirects: options.maxRedirects ?? 5,
      maxRetries: options.maxRetries ?? 1,
      defaultMaxBytes: options.defaultMaxBytes ?? DEFAULT_MAX_RESPONSE_BYTES,
      circuitBreakerThreshold: options.circuitBreakerThreshold ?? 5,
      random: options.random ?? Math.random,
      sleep: options.sleep ?? defaultSleep,
      now: options.now ?? Date.now,
    };
    this.gate = new ConcurrencyGate(this.options.maxConcurrent);
  }

  get budget(): ScanBudget {
    return this.options.budget;
  }

  /** The number of requests that ended as HTTP 429 after the retry policy stopped. */
  get rateLimited(): number {
    return this.rateLimitedCount;
  }

  async get(url: string, options: RequestOptions = {}): Promise<HttpResponse> {
    return this.request(url, { ...options, method: 'GET' });
  }

  async head(url: string, options: RequestOptions = {}): Promise<HttpResponse> {
    return this.request(url, { ...options, method: 'HEAD' });
  }

  async postJson(
    url: string,
    payload: unknown,
    options: RequestOptions = {},
  ): Promise<HttpResponse> {
    return this.request(url, {
      ...options,
      method: 'POST',
      body: JSON.stringify(payload),
      headers: { 'content-type': 'application/json', ...options.headers },
    });
  }

  async request(url: string, options: RequestOptions = {}): Promise<HttpResponse> {
    if (this.options.budget.aborted) {
      this.options.budget.noteRefusal();
      return failed(url, { kind: 'aborted', message: 'the scan was cancelled' });
    }
    if (this.options.budget.exhausted) {
      this.options.budget.noteRefusal();
      const reason = this.options.budget.exhaustionReason ?? 'the scan budget was spent';
      return failed(url, { kind: 'budget', message: `not requested: ${reason}` });
    }
    return this.attemptWithRetries(url, options);
  }

  private async attemptWithRetries(url: string, options: RequestOptions): Promise<HttpResponse> {
    const retries = options.noRetry === true ? 0 : this.options.maxRetries;
    // Each attempt gives its concurrency slot back before the wait of a retry.
    const send = async (): Promise<HttpResponse> =>
      this.gate.run(async () => this.attemptOnce(url, options));
    let last = await send();
    let rateLimitRetried = false;

    for (let attempt = 1; ; attempt += 1) {
      const plan = this.retryPlan(last, { attempt, retries, rateLimitRetried });
      if (!plan.retry) {
        return this.settleRateLimit(this.withAttemptCount(last, attempt), plan.reason);
      }
      rateLimitRetried ||= last.status === TOO_MANY_REQUESTS;
      const stopped = await this.waitBeforeRetry(
        url,
        this.withAttemptCount(last, attempt),
        plan.delayMs,
      );
      if (stopped !== null) return stopped;
      last = await send();
    }
  }

  /** Whether to send this request again, and after how long. A 429 gets one retry at most. */
  private retryPlan(
    response: HttpResponse,
    progress: { attempt: number; retries: number; rateLimitRetried: boolean },
  ): { retry: true; delayMs: number } | { retry: false; reason: string } {
    const { attempt, retries, rateLimitRetried } = progress;
    if (response.status !== TOO_MANY_REQUESTS) {
      return attempt <= retries && this.isRetryable(response)
        ? { retry: true, delayMs: this.backoffDelay(attempt) }
        : { retry: false, reason: '' };
    }
    if (rateLimitRetried) {
      return { retry: false, reason: 'it answered HTTP 429 again after one retry' };
    }
    if (attempt > retries) {
      const reason =
        retries === 0 ? 'retries are off for this request' : 'this request used all its retries';
      return { retry: false, reason };
    }
    const asked = retryAfterMs(response.headers.get('retry-after'), this.options.now());
    const delayMs = asked ?? this.backoffDelay(attempt);
    if (delayMs > RETRY_AFTER_MAX_MS) {
      return {
        retry: false,
        reason: `its Retry-After of ${delayMs}ms is longer than the ${RETRY_AFTER_MAX_MS}ms the scan waits`,
      };
    }
    if (delayMs >= this.options.budget.remainingMs) {
      return {
        retry: false,
        reason: `a retry wait of ${delayMs}ms is longer than the scan has left`,
      };
    }
    return { retry: true, delayMs };
  }

  /** Wait before a retry. Returns null when the retry can start, else the response to return. */
  private async waitBeforeRetry(
    url: string,
    last: HttpResponse,
    delayMs: number,
  ): Promise<HttpResponse | null> {
    const budget = this.options.budget;
    if (budget.exhausted) {
      const spent = budget.exhaustionReason ?? 'the scan budget was spent';
      return this.settleRateLimit(last, `no retry: ${spent}`);
    }
    if (delayMs > 0) {
      using request = budget.signalForRequest(delayMs);
      await this.options.sleep(delayMs, request.signal);
    }
    if (!budget.aborted) return null;
    budget.noteRefusal();
    return failed(url, { kind: 'aborted', message: 'the scan was cancelled' });
  }

  /** Change a final 429 into a `rate-limited` failure, so no check grades it. */
  private settleRateLimit(response: HttpResponse, reason: string): HttpResponse {
    if (response.status !== TOO_MANY_REQUESTS) return response;
    this.rateLimitedCount += 1;
    return {
      ...response,
      ok: false,
      failure: { kind: 'rate-limited', message: `rate limited (HTTP 429): ${reason}` },
    };
  }

  /** A failure after a retry names its attempts: the wait was longer than one request timeout. */
  private withAttemptCount(response: HttpResponse, attempts: number): HttpResponse {
    if (response.failure === null || attempts < 2 || !this.isRetryable(response)) return response;
    const message = `${response.failure.message}; ${attempts} attempts`;
    return { ...response, failure: { ...response.failure, message } };
  }

  private isRetryable(response: HttpResponse): boolean {
    if (response.failure === null) return RETRYABLE_STATUSES.has(response.status);
    return response.failure.kind === 'network' || response.failure.kind === 'timeout';
  }

  private backoffDelay(attempt: number): number {
    const window = Math.min(RETRY_MAX_DELAY_MS, RETRY_BASE_DELAY_MS * 2 ** (attempt - 1));
    return Math.round(window * (0.5 + this.options.random() * 0.5));
  }

  private async attemptOnce(requestedUrl: string, options: RequestOptions): Promise<HttpResponse> {
    const redirectChain: string[] = [];
    let hop: Hop = { url: requestedUrl, method: options.method ?? 'GET', body: options.body };

    for (let index = 0; index <= this.options.maxRedirects; index += 1) {
      const outcome = await this.sendOneHop(hop, options);
      if (outcome.kind === 'done') {
        return { ...outcome.response, requestedUrl, redirectChain };
      }
      redirectChain.push(outcome.next.url);
      hop = outcome.next;
    }

    return failed(
      requestedUrl,
      { kind: 'network', message: `more than ${this.options.maxRedirects} redirects` },
      redirectChain,
    );
  }

  private async sendOneHop(hop: Hop, options: RequestOptions): Promise<HopOutcome> {
    const origin = originOf(hop.url);
    if (origin !== null && this.abandonedOrigins.has(origin)) {
      // The client sends nothing, so this is a refusal: a check that reads the result reports `na`.
      this.options.budget.noteRefusal();
      return done(
        failed(hop.url, {
          kind: 'circuit-open',
          message: `stopped contacting ${origin} after ${this.options.circuitBreakerThreshold} consecutive failures`,
        }),
      );
    }

    if (!isPermittedOrigin(hop.url, options.allowedOrigins)) {
      this.options.budget.noteRefusal();
      return done(
        failed(hop.url, {
          kind: 'refused',
          reason: 'outside-request-origin',
          message:
            `refusing to follow this request to ${originOf(hop.url) ?? hop.url}: ` +
            'outside the origins it was authorised for',
        }),
      );
    }

    // No request timeout covers the DNS lookup of the policy, so the signal limits it.
    let allowed: Awaited<ReturnType<UrlPolicy['check']>>;
    try {
      allowed = await this.options.budget.race(
        this.options.policy.check(hop.url),
        'address check',
        this.options.requestTimeoutMs,
      );
    } catch (error) {
      return done(failed(hop.url, classifyThrow(error)));
    }
    if (allowed instanceof UrlRefusedError) {
      // The scanner declined the destination and sent nothing: a refusal.
      this.options.budget.noteRefusal();
      return done(
        failed(hop.url, {
          kind: 'refused',
          message: allowed.message,
          reason: allowed.reason,
        }),
      );
    }
    if (!this.options.budget.tryConsumeRequest()) {
      this.options.budget.noteRefusal();
      const reason = this.options.budget.exhaustionReason ?? 'the scan budget was spent';
      return done(failed(hop.url, { kind: 'budget', message: `not requested: ${reason}` }));
    }

    const response = await this.send(hop, options);
    if (response.failure !== null) {
      this.recordFailure(origin, response.failure);
      return done(response);
    }
    this.recordSuccess(origin);
    return redirectTarget(hop, response) ?? done(response);
  }

  private async send(hop: Hop, options: RequestOptions): Promise<HttpResponse> {
    using request = this.options.budget.signalForRequest(this.options.requestTimeoutMs);
    const { signal } = request;
    try {
      const response = await this.options.fetchImpl(hop.url, {
        method: hop.method,
        headers: { 'user-agent': this.options.userAgent, ...options.headers },
        // Manual, so the URL policy above validates each hop.
        redirect: 'manual',
        signal,
        ...(hop.body === undefined ? {} : { body: hop.body }),
      });
      const headers = ResponseHeaders.fromResponse(response);
      // Claim the allowance before the read, so concurrent responses cannot spend the same bytes.
      const succeeded = response.status >= 200 && response.status < 300;
      const asked = options.maxBytes ?? this.options.defaultMaxBytes;
      // A failed response is read only for a bot-challenge page, which needs the first 64 KiB. A
      // 404 is often a full HTML page of 400 KB.
      const requested = succeeded ? asked : Math.min(asked, NON_SUCCESS_BODY_BYTES);
      const allowance = this.allowanceFor(requested);
      let read = { text: '', bytes: 0, truncated: false };
      try {
        if (hop.method !== 'HEAD') {
          read = await readBodyCapped(response, allowance, headers, signal);
        }
      } finally {
        // The budget charges the bytes that arrived, also when the read did not finish.
        this.options.budget.settleBytes(
          allowance.granted,
          Math.max(read.bytes, allowance.consumed),
        );
      }
      const reserved = allowance.granted;

      // A body that is cut because the budget was short is not the content of the site: a refusal.
      if (read.truncated && reserved < requested) {
        this.options.budget.noteRefusal();
        const reason =
          this.options.budget.exhaustionReason ?? 'the response byte budget was nearly spent';
        return failed(hop.url, {
          kind: 'budget',
          message: `read only ${read.bytes} of up to ${requested} bytes: ${reason}`,
        });
      }

      return {
        requestedUrl: hop.url,
        url: response.url === '' ? hop.url : response.url,
        status: response.status,
        ok: succeeded,
        headers,
        body: read.text,
        byteLength: read.bytes,
        truncated: read.truncated,
        redirectChain: [],
        failure: null,
      };
    } catch (error) {
      return failed(hop.url, classifyThrow(error));
    }
  }

  /** A byte claim for one response. The first slice is claimed before the read. */
  private allowanceFor(requested: number): ByteAllowance {
    const budget = this.options.budget;
    let granted = budget.reserveBytes(Math.min(requested, RESERVATION_SLICE));
    return {
      consumed: 0,
      get granted(): number {
        return granted;
      },
      extend(): number {
        const wanted = Math.min(granted + RESERVATION_SLICE, requested);
        granted = budget.extendReservation(granted, wanted);
        return granted;
      },
    };
  }

  private recordFailure(origin: string | null, failure: RequestFailure): void {
    if (origin === null) return;
    if (failure.kind !== 'network' && failure.kind !== 'timeout') return;
    const count = (this.breaker.get(origin) ?? 0) + 1;
    this.breaker.set(origin, count);
    if (count >= this.options.circuitBreakerThreshold) this.abandonedOrigins.add(origin);
  }

  private recordSuccess(origin: string | null): void {
    if (origin !== null) this.breaker.delete(origin);
  }
}

interface Hop {
  readonly url: string;
  readonly method: 'GET' | 'HEAD' | 'POST';
  readonly body: string | undefined;
}

type HopOutcome =
  | { readonly kind: 'done'; readonly response: HttpResponse }
  | { readonly kind: 'redirect'; readonly next: Hop };

function done(response: HttpResponse): HopOutcome {
  return { kind: 'done', response };
}

/** The next hop, or null. 303 becomes GET, as do 301 and 302 for methods other than GET or HEAD. */
function redirectTarget(hop: Hop, response: HttpResponse): HopOutcome | null {
  const location = response.headers.get('location');
  if (!REDIRECT_STATUSES.has(response.status) || location === undefined || location === '') {
    return null;
  }
  let nextUrl: string;
  try {
    nextUrl = new URL(location, hop.url).toString();
  } catch {
    return null;
  }
  const downgrades = response.status === 303 || (response.status < 307 && hop.method === 'POST');
  return {
    kind: 'redirect',
    next: {
      url: nextUrl,
      method: downgrades ? 'GET' : hop.method,
      body: downgrades ? undefined : hop.body,
    },
  };
}

/** Compares full origins: `http://example.com:8080` is not `https://example.com`. */
function isPermittedOrigin(url: string, allowedOrigins: readonly string[] | undefined): boolean {
  if (allowedOrigins === undefined) return true;
  const origin = originOf(url);
  return origin !== null && allowedOrigins.includes(origin);
}

export function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

function classifyThrow(error: unknown): RequestFailure {
  if (isHoneyguideError(error)) {
    if (error.code === 'ABORTED') return { kind: 'aborted', message: error.message };
    if (error.code === 'DEADLINE_EXCEEDED') return { kind: 'timeout', message: error.message };
    if (error.code === 'BUDGET_EXCEEDED') return { kind: 'budget', message: error.message };
  }
  if (error instanceof Error && error.name === 'AbortError') {
    // The AbortError can wrap the reason of the scan.
    const reason: unknown = (error as { cause?: unknown }).cause;
    if (isHoneyguideError(reason) && reason.code === 'ABORTED') {
      return { kind: 'aborted', message: reason.message };
    }
    return { kind: 'timeout', message: 'request timed out' };
  }
  return { kind: 'network', message: errorMessage(error) };
}

function failed(
  requestedUrl: string,
  failure: RequestFailure,
  redirectChain: readonly string[] = [],
): HttpResponse {
  return {
    requestedUrl,
    url: requestedUrl,
    status: 0,
    ok: false,
    headers: new ResponseHeaders(),
    body: '',
    byteLength: 0,
    truncated: false,
    redirectChain,
    failure,
  };
}

/** A claim on the byte budget of the scan, which can grow during the read. */
interface ByteAllowance {
  readonly granted: number;
  extend(): number;
  /** The bytes received so far. The budget charges this count when the read throws. */
  consumed: number;
}

/** The size of one claim. Small, so parallel reads keep their share. */
const RESERVATION_SLICE = 64 * 1024;

/** The part of a non-2xx body that the client reads. Challenge detection needs 64 KiB. */
const NON_SUCCESS_BODY_BYTES = 256 * 1024;

function growAllowance(allowance: ByteAllowance, needed: number, granted: number): number {
  let current = granted;
  while (needed > current) {
    const grown = allowance.extend();
    if (grown === current) return current;
    current = grown;
  }
  return current;
}

/**
 * Read a response body as a stream. The byte counter decides the end, not `Content-Length`. At the
 * cap, the code cancels the reader, which closes the connection: a body can have no end.
 */
async function readBodyCapped(
  response: FetchResponse,
  allowance: ByteAllowance,
  headers: ResponseHeaders,
  signal?: AbortSignal,
): Promise<{ text: string; bytes: number; truncated: boolean }> {
  let maxBytes = allowance.granted;
  if (maxBytes <= 0) {
    await cancelBody(response);
    return { text: '', bytes: 0, truncated: true };
  }

  const decoder = decoderFor(headers);
  const stream = response.body;
  // A fetch stand-in or an older polyfill can return a body that has only `text()`.
  if (stream === null) {
    const whole = await response.text();
    const bytes = byteLengthOf(whole);
    // Grow the claim to cover the bytes that arrived, as the streaming path does.
    maxBytes = growAllowance(allowance, bytes, maxBytes);
    if (bytes <= maxBytes) return { text: whole, bytes, truncated: false };
    return { text: whole.slice(0, maxBytes), bytes: maxBytes, truncated: true };
  }

  const reader = stream.getReader();
  const parts: string[] = [];
  let bytes = 0;
  try {
    for (;;) {
      // A body can stall after its headers arrive, and not every fetch passes the signal to the
      // stream.
      const { done, value } = await readChunk(reader, signal);
      if (done) break;
      // A read that is not done and has no chunk is a broken stream, not the end of the body.
      if (value === undefined) throw new TypeError('the response body gave a read with no chunk');
      bytes += value.byteLength;
      maxBytes = growAllowance(allowance, bytes, maxBytes);
      // Never more than the grant: the code below discards the bytes past the cap.
      allowance.consumed = Math.min(bytes, maxBytes);
      if (bytes > maxBytes) {
        const keep = value.byteLength - (bytes - maxBytes);
        if (keep > 0) parts.push(decoder.decode(value.subarray(0, keep), { stream: true }));
        parts.push(decoder.decode());
        await reader.cancel().catch(() => undefined);
        return { text: parts.join(''), bytes: maxBytes, truncated: true };
      }
      parts.push(decoder.decode(value, { stream: true }));
    }
    parts.push(decoder.decode());
    return { text: parts.join(''), bytes, truncated: false };
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    // A body that stops before its end is not the resource, so the caller gets the error.
    throw error;
  } finally {
    reader.releaseLock();
  }
}

async function readChunk(reader: BodyReader, signal: AbortSignal | undefined): Promise<BodyChunk> {
  if (signal === undefined) return reader.read();
  if (signal.aborted) throw abortReason(signal);

  // A list: the compiler cannot see an assignment in a callback, and narrows one binding to null.
  const listeners: (() => void)[] = [];
  try {
    return await Promise.race([
      reader.read(),
      new Promise<never>((_resolve, reject) => {
        const onAbort = (): void => {
          reject(abortReason(signal));
        };
        listeners.push(onAbort);
        signal.addEventListener('abort', onAbort, { once: true });
      }),
    ]);
  } finally {
    for (const listener of listeners) signal.removeEventListener('abort', listener);
  }
}

function abortReason(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof Error) return reason;
  const error = new Error('the request was aborted while its body was being read');
  error.name = 'AbortError';
  return error;
}

async function cancelBody(response: FetchResponse): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // A body that does not cancel needs no action.
  }
}

function decoderFor(headers: ResponseHeaders): TextDecoder {
  const charset = /charset=([^;\s]+)/i.exec(headers.text('content-type'))?.[1];
  if (charset === undefined) return new TextDecoder('utf-8');
  try {
    return new TextDecoder(charset.replace(/['"]/g, ''));
  } catch {
    return new TextDecoder('utf-8');
  }
}

function byteLengthOf(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

/** The timer keeps the event loop open: with an unref'd timer, Node can exit during the wait. */
async function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** `Retry-After` is whole seconds or an HTTP date (RFC 9110 section 10.2.3). */
const RETRY_AFTER_SECONDS = /^\d+$/;

/** The wait of a `Retry-After` header in milliseconds, or null. A date in the past gives 0. */
function retryAfterMs(header: string | undefined, nowMs: number): number | null {
  const value = header?.trim();
  if (value === undefined || value === '') return null;
  if (RETRY_AFTER_SECONDS.test(value)) return Number(value) * 1_000;
  const date = Date.parse(value);
  if (Number.isNaN(date)) return null;
  return Math.max(0, date - nowMs);
}

/**
 * At most `limit` operations at one time, first in, first out. A task that finishes gives its
 * permit directly to the next waiter: a test of `active >= limit` before the await lets the count
 * pass the limit.
 */
class ConcurrencyGate {
  private available: number;
  private readonly queue: (() => void)[] = [];

  constructor(limit: number) {
    this.available = limit;
  }

  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.available === 0) {
      await new Promise<void>((resolve) => this.queue.push(resolve));
    } else {
      this.available -= 1;
    }

    try {
      return await task();
    } finally {
      const next = this.queue.shift();
      if (next === undefined) this.available += 1;
      else next();
    }
  }
}
