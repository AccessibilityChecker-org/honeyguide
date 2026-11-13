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
 *   - an HTTP 429 is retried once, after the server's `Retry-After` time when
 *     that time is short and inside the scan deadline
 *   - a per-origin circuit breaker stops the scan from hammering a host that is
 *     already failing
 *
 * A failed request is a value, not an exception: checks need to say "the
 * homepage answered 503" without a try/catch around every call.
 */

import { errorMessage, isHoneyguideError } from '../errors.js';
import type { ScanBudget } from './budget.js';
import type { UrlPolicy } from './url-policy.js';
import { UrlRefusedError } from '../errors.js';

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

/** Case-insensitive read-only view of response headers. */
class ResponseHeaders {
  private readonly entries: ReadonlyMap<string, string>;

  constructor(source: Iterable<readonly [string, string]> = []) {
    const map = new Map<string, string>();
    for (const [name, value] of source) {
      const key = name.toLowerCase();
      // `Headers` gives each `Set-Cookie` as its own entry. One per line, so
      // that a later cookie does not replace the cookies before it.
      const earlier = key === 'set-cookie' ? map.get(key) : undefined;
      map.set(key, earlier === undefined ? value : `${earlier}\n${value}`);
    }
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

export type FailureKind =
  | 'refused'
  | 'network'
  | 'timeout'
  | 'budget'
  | 'aborted'
  | 'circuit-open'
  | 'rate-limited';

/**
 * The failure kinds whose response says nothing about the site: nothing was
 * sent, or the site declined to answer this scan.
 *
 * A record over every kind, so a kind added to the union and not decided here
 * is a compile error. A missed `circuit-open` once graded every resource after
 * the breaker opened as a measured absence.
 *
 * `network` and `timeout` count as evidence: the request was made and the
 * target really did fail to answer, which is a fact about the target.
 *
 * `rate-limited` IS here although the request was sent. A 429 says the site
 * refused this client at this moment. It says nothing about the resource, so
 * a 429 on `/llms.txt` is not evidence that the site has no llms.txt.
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

/** Does this response carry no evidence about the site, so a check must not grade it? */
export function carriesNoEvidence(failure: RequestFailure | null): boolean {
  return failure !== null && NO_EVIDENCE_FAILURE_KINDS[failure.kind];
}

export interface RequestFailure {
  readonly kind: FailureKind;
  readonly message: string;
  /** Present for `refused`: the URL policy's stable reason slug. */
  readonly reason?: string;
}

export interface HttpResponse {
  /** The URL the caller asked for. */
  readonly requestedUrl: string;
  /** The URL that actually answered, after redirects. */
  readonly url: string;
  /** HTTP status, or 0 when no HTTP response was received. A `rate-limited` failure keeps its 429. */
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
  /**
   * Restrict this request, and every redirect it follows, to these origins.
   *
   * The URL policy decides what is safe to contact at all; this decides what
   * this particular request was authorised to contact. Without it a target can
   * answer an approved POST with a 307 to another public origin, and the body,
   * the headers and the session id follow it there.
   */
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
  /** Consecutive transport failures to one origin before it is abandoned. */
  readonly circuitBreakerThreshold?: number;
  /** Injectable for deterministic backoff in tests. */
  readonly random?: () => number;
  /**
   * Injectable sleep, so retry timing can be tested without waiting. It must
   * resolve early when `signal` aborts, so a cancelled scan stops waiting.
   */
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  /** Injectable clock for `Retry-After` dates. Pass the budget's clock in tests. */
  readonly now?: () => number;
}

const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);
const RETRYABLE_STATUSES: ReadonlySet<number> = new Set([502, 503, 504]);
const RETRY_BASE_DELAY_MS = 200;
const RETRY_MAX_DELAY_MS = 2_000;
const TOO_MANY_REQUESTS = 429;
/**
 * The longest `Retry-After` wait a scan accepts. A longer wait gets no retry:
 * one rate-limited resource must not hold a scan of some forty requests.
 */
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
      requestTimeoutMs: options.requestTimeoutMs ?? 12_000,
      maxConcurrent: options.maxConcurrent ?? 6,
      maxRedirects: options.maxRedirects ?? 5,
      maxRetries: options.maxRetries ?? 1,
      defaultMaxBytes: options.defaultMaxBytes ?? 2 * 1024 * 1024,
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

  /** How many requests ended as HTTP 429 after the retry policy gave up. */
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

  /** Run a request through the budget and the retry policy; each attempt passes the gate. */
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
    // Each attempt takes a concurrency slot and gives it back before the wait.
    // A retry that sleeps for `Retry-After` must not hold a slot the rest of
    // the fan-out needs.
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

  /**
   * Whether to send this request again, and after how long.
   *
   * A 429 gets one retry at most. The wait is the server's `Retry-After` when
   * it sends one, else the normal backoff. A wait longer than
   * `RETRY_AFTER_MAX_MS`, or longer than the scan has left, gets no retry: the
   * scan deadline stays in control of the total time.
   */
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

  /**
   * Wait before a retry. The caller's abort and the scan deadline both cut the
   * wait short.
   *
   * @returns null when the retry can go ahead, else the response to give back.
   */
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

  /**
   * Turn a final 429 into a `rate-limited` failure, so no check grades it.
   *
   * The status and headers stay, because they are what the site answered.
   */
  private settleRateLimit(response: HttpResponse, reason: string): HttpResponse {
    if (response.status !== TOO_MANY_REQUESTS) return response;
    this.rateLimitedCount += 1;
    return {
      ...response,
      ok: false,
      failure: { kind: 'rate-limited', message: `rate limited (HTTP 429): ${reason}` },
    };
  }

  /**
   * "request exceeded 3000ms" after two attempts reads as a 3-second wait to a
   * person who waited more than 6 seconds, so a failure that used a retry
   * says how many attempts it took.
   */
  private withAttemptCount(response: HttpResponse, attempts: number): HttpResponse {
    if (response.failure === null || attempts < 2 || !this.isRetryable(response)) return response;
    const message = `${response.failure.message}; ${attempts} attempts`;
    return { ...response, failure: { ...response.failure, message } };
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
      // Nothing is sent, so this counts as a refusal: a check that reads the
      // result must report `na`, not the absence of whatever it asked for.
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

    // The policy resolves DNS, which is awaited work outside any request
    // timeout. Bound it, or a hanging resolver outlives the scan deadline.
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
      // The scanner declined the destination. Nothing was sent, so a check
      // reading this must report `na` rather than the target's absence.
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
        // Manual, so every hop is revalidated by the URL policy above.
        redirect: 'manual',
        signal,
        ...(hop.body === undefined ? {} : { body: hop.body }),
      });
      const headers = ResponseHeaders.fromResponse(response);
      // Claim the allowance BEFORE reading, so concurrent responses cannot each
      // spend the same remaining bytes, and hand back whatever is unused.
      // Claimed in slices and grown as the body arrives: still safe under
      // concurrency, because bytes are claimed before they are accepted, and
      // without six parallel requests each holding a whole `maxResponseBytes`
      // they will not use. A claim that cannot grow to the caller's cap and a
      // body that wanted more is reported below, never read around.
      const succeeded = response.status >= 200 && response.status < 300;
      const asked = options.maxBytes ?? this.options.defaultMaxBytes;
      // Nothing is graded on the content of a failed response beyond
      // recognising a bot-challenge page, which reads the first 64 KiB. A 404
      // is routinely a full 400 KB HTML page on a modern store, and reading
      // twenty of them was a visible share of a scan's wall time.
      const requested = succeeded ? asked : Math.min(asked, NON_SUCCESS_BODY_BYTES);
      const allowance = this.allowanceFor(requested);
      let read = { text: '', bytes: 0, truncated: false };
      try {
        if (hop.method !== 'HEAD') {
          read = await readBodyCapped(response, allowance, headers, signal);
        }
      } finally {
        // Whatever arrived is charged, whether or not the read finished.
        this.options.budget.settleBytes(
          allowance.granted,
          Math.max(read.bytes, allowance.consumed),
        );
      }
      const reserved = allowance.granted;

      // A body cut short because the BUDGET was short is not the site's
      // content, and a check grading it states something false about the site.
      // It returned `ok: true` with an empty body and no failure, so nothing
      // downstream could tell. Report it the way a refused request is reported.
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

  /**
   * A byte claim for one response, grown as the body arrives.
   *
   * The first slice is claimed before anything is read, so a response can
   * never spend bytes another in-flight read has already claimed.
   */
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

/**
 * Is this URL within the origins the caller authorised for this request?
 *
 * Compares full ORIGINS, so a different scheme or port is a different
 * destination: `http://example.com:8080` is not `https://example.com`.
 */
function isPermittedOrigin(url: string, allowedOrigins: readonly string[] | undefined): boolean {
  if (allowedOrigins === undefined) return true;
  const origin = originOf(url);
  return origin !== null && allowedOrigins.includes(origin);
}

/** The origin of a URL, or `null` when the text is not a URL. */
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

/** A claim on the scan's byte budget that can be grown while reading. */
interface ByteAllowance {
  /** Bytes claimed so far, and therefore safe to accept. */
  readonly granted: number;
  /** Claim another slice, up to the caller's own cap. Returns the new total. */
  extend(): number;
  /**
   * Bytes actually received so far, kept current as chunks arrive.
   *
   * The read result carries the count only when the read completes. A body
   * that timed out or was aborted half-way threw past that, and the bytes it
   * had already pulled off the wire were never charged, so a scan could exceed
   * `maxTotalBytes` by one partial body per failure.
   */
  consumed: number;
}

/** How much is claimed at a time. Small enough not to starve siblings. */
const RESERVATION_SLICE = 64 * 1024;

/** How much of a non-2xx body is worth reading. Challenge detection needs 64 KiB. */
const NON_SUCCESS_BODY_BYTES = 256 * 1024;

/** Claim more until it covers `needed`, or until the budget will give no more. */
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
 * Read a response body as a stream, stopping when the allowance can grow no further.
 *
 * The byte counter is authoritative: `Content-Length` is a hint from the server
 * and a chunked response has none at all. When the cap is hit the reader is
 * cancelled, which closes the connection rather than politely draining a body
 * that may never end.
 */
async function readBodyCapped(
  response: Response,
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
  // `Response.body` is typed as a stream, but a fetch stand-in or an older
  // polyfill may hand back something that only implements `text()`.
  if (stream === null) {
    // A fetch stand-in without a stream. Read it, then enforce the cap on the
    // decoded result: the best that can be done once buffering already happened.
    const whole = await response.text();
    const bytes = byteLengthOf(whole);
    // Grow the claim to cover what arrived, exactly as the streaming path
    // does. Without this, the first 64 KiB slice was the whole allowance here,
    // so every page over 64 KiB came back as a budget failure (with 31.9 MiB
    // of a 32 MiB budget unspent) for any caller passing a `text()`-only fetch.
    maxBytes = growAllowance(allowance, bytes, maxBytes);
    if (bytes <= maxBytes) return { text: whole, bytes, truncated: false };
    return { text: whole.slice(0, maxBytes), bytes: maxBytes, truncated: true };
  }

  const reader = stream.getReader();
  const parts: string[] = [];
  let bytes = 0;
  try {
    for (;;) {
      // A body that stalls after its headers arrive is otherwise an unbounded
      // wait: the request timeout has already produced a Response, and not
      // every fetch implementation propagates the signal into the body stream.
      const { done, value } = await readChunk(reader, signal);
      if (done) break;
      bytes += value.byteLength;
      // Grow the claim rather than truncating, while the budget allows it.
      maxBytes = growAllowance(allowance, bytes, maxBytes);
      // Charged even if the read is later aborted. Never more than was
      // granted: bytes past the cap are discarded below, not kept.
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
    // Stop the transfer rather than leaving it open behind us.
    await reader.cancel().catch(() => undefined);
    // A body that stops before its end is not the resource: the caller gets the
    // error, never the part that arrived.
    throw error;
  } finally {
    reader.releaseLock();
  }
}

/** One chunk, or a rejection when the request's signal fires first. */
async function readChunk(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal | undefined,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  if (signal === undefined) return reader.read();
  if (signal.aborted) throw abortReason(signal);

  // Collected rather than held in a single binding: the assignment happens
  // inside a callback, so the compiler cannot see it and narrows to null.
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

/** `Retry-After` is either whole seconds or an HTTP date (RFC 9110 section 10.2.3). */
const RETRY_AFTER_SECONDS = /^\d+$/;

/**
 * The wait a `Retry-After` header asks for, in milliseconds, or null when the
 * header is absent or unreadable. A date in the past asks for no wait.
 */
function retryAfterMs(header: string | undefined, nowMs: number): number | null {
  const value = header?.trim();
  if (value === undefined || value === '') return null;
  if (RETRY_AFTER_SECONDS.test(value)) return Number(value) * 1_000;
  const date = Date.parse(value);
  if (Number.isNaN(date)) return null;
  return Math.max(0, date - nowMs);
}

/**
 * At most `limit` operations in flight, FIFO.
 *
 * Permits, handed over. A finishing task gives its permit DIRECTLY to the next
 * waiter, or returns it to the pool when nobody is waiting; a waiter never
 * claims one for itself.
 *
 * The version this replaces tested `active >= limit` once and incremented
 * after the await, which let the count exceed the limit: a waiter's
 * continuation is a microtask queued behind whatever was already there, so a
 * `run()` from an earlier microtask saw a free slot, took it, and the parked
 * waiter then incremented on top. Measured at `maxConcurrent: 1` with a
 * request arriving from a twenty-deep microtask chain: peak 2.
 *
 * A `while` loop around the same test also removes that, but it leaves the
 * permit in the pool while a waiter is being woken, so the two can be held at
 * once and correctness rests on the waiter re-checking in time. Handing the
 * permit over directly removes the question: it is never in the pool and held
 * by a waiter simultaneously, and a woken waiter has nothing to re-check.
 */
class ConcurrencyGate {
  private available: number;
  private readonly queue: (() => void)[] = [];

  constructor(limit: number) {
    this.available = limit;
  }

  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.available === 0) {
      // Parked until a finishing task hands its permit over. Nothing is
      // re-checked on waking: holding the permit is what being woken means.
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
