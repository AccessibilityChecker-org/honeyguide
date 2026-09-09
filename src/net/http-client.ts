/**
 * The single outbound HTTP path for the readiness scanner.
 *
 * A scanner is a network client acting on someone's behalf, so the controls
 * that keep it well behaved live here rather than being sprinkled across the
 * checks:
 *
 *   - redirects are followed MANUALLY, revalidating every hop against the URL
 *     policy, because a public origin redirecting into a private network was
 *     the whole shape of the SSRF finding
 *   - response bodies are read as a STREAM against a byte counter and the
 *     reader is cancelled at the cap, so a chunked or endlessly streaming body
 *     cannot be buffered first and measured afterwards
 *   - a declared `Content-Length` is used as a hint only; it is never trusted
 *   - every request draws on a shared scan budget (deadline, total bytes,
 *     total requests) and on the caller's abort signal
 *   - retries happen only for genuinely transient failures, with capped
 *     jittered backoff and a retry budget
 *   - a per-origin circuit breaker stops the scan from hammering a host that is
 *     already failing
 *
 * A failed request is a value, not an exception: checks need to say "the
 * homepage answered 503" without a try/catch around every call.
 */

import { errorMessage, isHoneyguideError } from '../errors.js';
import type { ScanBudget } from './budget.js';
import type { UrlPolicy } from './url-policy.js';
import { UrlBlockedError } from '../errors.js';

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

/** Case-insensitive read-only view of response headers. */
export class ResponseHeaders {
  private readonly entries: ReadonlyMap<string, string>;

  constructor(source: Iterable<readonly [string, string]> = []) {
    const map = new Map<string, string>();
    for (const [name, value] of source) map.set(name.toLowerCase(), value);
    this.entries = map;
  }

  static fromResponse(response: Response): ResponseHeaders {
    const collected: [string, string][] = [];
    try {
      response.headers.forEach((value, name) => collected.push([name, value]));
    } catch {
      // A fetch stand-in may expose headers that do not iterate. Better an empty
      // header set than a crashed scan.
    }
    return new ResponseHeaders(collected);
  }

  get(name: string): string | undefined {
    return this.entries.get(name.toLowerCase());
  }

  has(name: string): boolean {
    return this.entries.has(name.toLowerCase());
  }

  /** A header's value, or the empty string. For building evidence strings. */
  text(name: string): string {
    return this.get(name) ?? '';
  }

  toObject(): Record<string, string> {
    return Object.fromEntries(this.entries);
  }
}

export type FailureKind = 'blocked' | 'network' | 'timeout' | 'budget' | 'aborted' | 'circuit-open';

export interface RequestFailure {
  readonly kind: FailureKind;
  readonly message: string;
  /** Present for `blocked`: the URL policy's stable reason slug. */
  readonly reason?: string;
}

export interface HttpResponse {
  /** The URL the caller asked for. */
  readonly requestedUrl: string;
  /** The URL that actually answered, after redirects. */
  readonly url: string;
  /** HTTP status, or 0 when no HTTP response was received. */
  readonly status: number;
  readonly ok: boolean;
  readonly headers: ResponseHeaders;
  /** Decoded body, empty for HEAD and for failures. */
  readonly body: string;
  /** Decoded byte count actually read. */
  readonly byteLength: number;
  /** True when the body hit its size cap and was cut short. */
  readonly truncated: boolean;
  readonly redirectChain: readonly string[];
  /** Non-null when no usable HTTP response was obtained. */
  readonly failure: RequestFailure | null;
}

export interface RequestOptions {
  readonly method?: 'GET' | 'HEAD' | 'POST';
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
  /** Per-response byte cap. Defaults to the client's `defaultMaxBytes`. */
  readonly maxBytes?: number;
  /** Do not retry this request even if the failure looks transient. */
  readonly noRetry?: boolean;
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
  /** Consecutive transport failures to one origin before it is abandoned. */
  readonly circuitBreakerThreshold?: number;
  /** Injectable for deterministic backoff in tests. */
  readonly random?: () => number;
  /** Injectable sleep, so retry timing can be tested without waiting. */
  readonly sleep?: (ms: number) => Promise<void>;
}

const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);
const RETRYABLE_STATUSES: ReadonlySet<number> = new Set([502, 503, 504]);
const RETRY_BASE_DELAY_MS = 200;
const RETRY_MAX_DELAY_MS = 2_000;

export class HttpClient {
  private readonly options: Required<Omit<HttpClientOptions, 'fetchImpl' | 'policy' | 'budget'>> &
    Pick<HttpClientOptions, 'fetchImpl' | 'policy' | 'budget'>;
  private readonly gate: ConcurrencyGate;
  private readonly breaker = new Map<string, number>();
  private readonly abandonedOrigins = new Set<string>();

  constructor(options: HttpClientOptions) {
    this.options = {
      ...options,
      requestTimeoutMs: options.requestTimeoutMs ?? 12_000,
      maxConcurrent: options.maxConcurrent ?? 6,
      maxRedirects: options.maxRedirects ?? 5,
      maxRetries: options.maxRetries ?? 1,
      defaultMaxBytes: options.defaultMaxBytes ?? 2 * 1024 * 1024,
      circuitBreakerThreshold: options.circuitBreakerThreshold ?? 5,
      random: options.random ?? Math.random,
      sleep: options.sleep ?? defaultSleep,
    };
    this.gate = new ConcurrencyGate(this.options.maxConcurrent);
  }

  get budget(): ScanBudget {
    return this.options.budget;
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

  /** Run a request through the gate, the budget, the breaker and the retry policy. */
  async request(url: string, options: RequestOptions = {}): Promise<HttpResponse> {
    if (this.options.budget.aborted) {
      return failed(url, { kind: 'aborted', message: 'the scan was cancelled' });
    }
    if (this.options.budget.exhausted) {
      const reason = this.options.budget.exhaustionReason ?? 'the scan budget was spent';
      return failed(url, { kind: 'budget', message: `not requested: ${reason}` });
    }
    return this.gate.run(async () => this.attemptWithRetries(url, options));
  }

  private async attemptWithRetries(url: string, options: RequestOptions): Promise<HttpResponse> {
    const maxAttempts = options.noRetry === true ? 1 : this.options.maxRetries + 1;
    let last: HttpResponse | null = null;

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      if (attempt > 0) {
        if (this.options.budget.exhausted) break;
        await this.options.sleep(this.backoffDelay(attempt));
      }
      last = await this.attemptOnce(url, options);
      if (!this.isRetryable(last)) return last;
    }
    return last ?? failed(url, { kind: 'budget', message: 'no attempt was made' });
  }

  private isRetryable(response: HttpResponse): boolean {
    if (response.failure === null) return RETRYABLE_STATUSES.has(response.status);
    return response.failure.kind === 'network' || response.failure.kind === 'timeout';
  }

  /** Full jitter over an exponentially growing window, capped. */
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

  /** One hop: breaker, policy, budget, request, then redirect handling. */
  private async sendOneHop(hop: Hop, options: RequestOptions): Promise<HopOutcome> {
    const origin = originOf(hop.url);
    if (origin !== null && this.abandonedOrigins.has(origin)) {
      return done(
        failed(hop.url, {
          kind: 'circuit-open',
          message: `stopped contacting ${origin} after ${this.options.circuitBreakerThreshold} consecutive failures`,
        }),
      );
    }

    const allowed = await this.options.policy.check(hop.url);
    if (allowed instanceof UrlBlockedError) {
      return done(
        failed(hop.url, {
          kind: 'blocked',
          message: allowed.message,
          reason: allowed.reason,
        }),
      );
    }
    if (!this.options.budget.tryConsumeRequest()) {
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
    const { signal, dispose } = this.options.budget.signalForRequest(this.options.requestTimeoutMs);
    try {
      const response = await this.options.fetchImpl(hop.url, {
        method: hop.method,
        headers: { 'user-agent': this.options.userAgent, ...options.headers },
        // Manual, so every hop is revalidated by the URL policy above.
        redirect: 'manual',
        signal,
        ...(hop.body === undefined ? {} : { body: hop.body }),
      });
      const headers = ResponseHeaders.fromResponse(response);
      const cap = this.options.budget.capFor(options.maxBytes ?? this.options.defaultMaxBytes);
      const read =
        hop.method === 'HEAD'
          ? { text: '', bytes: 0, truncated: false }
          : await readBodyCapped(response, cap, headers);
      this.options.budget.spendBytes(read.bytes);

      return {
        requestedUrl: hop.url,
        url: response.url === '' ? hop.url : response.url,
        status: response.status,
        ok: response.status >= 200 && response.status < 300,
        headers,
        body: read.text,
        byteLength: read.bytes,
        truncated: read.truncated,
        redirectChain: [],
        failure: null,
      };
    } catch (error) {
      return failed(hop.url, classifyThrow(error));
    } finally {
      dispose();
    }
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

/**
 * The next hop, or null when this response ends the exchange.
 *
 * 303 always becomes GET, and so do 301 and 302 for anything that was not
 * GET or HEAD, which is what every browser and HTTP client does in practice.
 */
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

function originOf(url: string): string | null {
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
    // The AbortError may be wrapping our own reason; prefer that when present.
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

/**
 * Read a response body as a stream, stopping at `maxBytes`.
 *
 * The byte counter is authoritative: `Content-Length` is a hint from the server
 * and a chunked response has none at all. When the cap is hit the reader is
 * cancelled, which closes the connection rather than politely draining a body
 * that may never end.
 */
export async function readBodyCapped(
  response: Response,
  maxBytes: number,
  headers: ResponseHeaders,
): Promise<{ text: string; bytes: number; truncated: boolean }> {
  if (maxBytes <= 0) {
    await cancelBody(response);
    return { text: '', bytes: 0, truncated: true };
  }

  const decoder = decoderFor(headers);
  const stream = response.body;
  // `Response.body` is typed as a stream, but a fetch stand-in or an older
  // polyfill may hand back something that only implements `text()`.
  if (stream === null) {
    // A fetch stand-in without a stream. Read it, then enforce the cap on the
    // decoded result: the best that can be done once buffering already happened.
    const whole = await response.text().catch(() => '');
    const bytes = byteLengthOf(whole);
    if (bytes <= maxBytes) return { text: whole, bytes, truncated: false };
    return { text: whole.slice(0, maxBytes), bytes: maxBytes, truncated: true };
  }

  const reader = stream.getReader();
  const parts: string[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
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
  } catch {
    // A stream that errors mid-read still yields whatever arrived.
    return { text: parts.join(''), bytes, truncated: true };
  } finally {
    reader.releaseLock();
  }
}

async function cancelBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // Nothing useful to do if the body will not cancel.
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

/**
 * Backoff between retries. The timer must hold the event loop open: an unref'd
 * timer lets Node drain the loop while a retry is still waiting, and the scan
 * never finishes.
 */
async function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** At most `limit` operations in flight, FIFO. */
class ConcurrencyGate {
  private active = 0;
  private readonly queue: (() => void)[] = [];

  constructor(private readonly limit: number) {}

  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.active >= this.limit) {
      await new Promise<void>((resolve) => this.queue.push(resolve));
    }
    this.active += 1;
    try {
      return await task();
    } finally {
      this.active -= 1;
      this.queue.shift()?.();
    }
  }
}
