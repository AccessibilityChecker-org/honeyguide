import { InvalidArgumentError, TargetUnreachableError } from '../errors.js';
import { UrlPolicy } from '../net/url-policy.js';
import type { DnsResolver } from '../net/url-policy.js';
import type { JsonRecord } from '../validate.js';
import {
  assertBoolean,
  assertFunction,
  assertKnownKeys,
  assertNonEmptyString,
  assertNumberInRange,
  assertStringArray,
  optionsObject,
} from '../validate.js';
import { DEFAULT_MAX_RESPONSE_BYTES, DEFAULT_TIMEOUT_MS } from '../net/defaults.js';
import { DEFAULT_DEADLINE_MS } from './limits.js';
import type { ResolvedReadinessOptions, ScanProgress } from './types.js';

/** The User-Agent of the requests of the scanner. */
export const DEFAULT_USER_AGENT =
  'Honeyguide-Readiness/1.0 (+https://github.com/AccessibilityChecker-org/honeyguide)';

/** The options of `checkReadiness`, `scanOrigin`, `scanPage` and `verifyCheck`. */
export interface ReadinessOptions {
  /** The fetch implementation. Defaults to the global. */
  fetch?: typeof fetch;
  /** Run the active protocol probes (a live MCP session). Default false. */
  probe?: boolean;
  /**
   * Let the MCP probe contact endpoints on other origins that the target names. Default false: a
   * manifest of the site must not select the hosts that your scanner contacts.
   */
  probeAllowCrossOrigin?: boolean;
  /** The exact hostnames whose cross-origin MCP endpoints the probe may contact. */
  probeEndpointHosts?: readonly string[];
  /**
   * Let the probe call a tool that does not exist, to grade the error contract. Default false: a
   * conforming server rejects the call with no side effect, but the server is not yours.
   */
  probeCallUnknownTool?: boolean;
  /**
   * Set false to skip the AI user-agent homepage fetches (one for each entry of
   * `PROBE_USER_AGENTS`).
   */
  uaProbes?: boolean;
  /** Per-request timeout in ms. Default 12000. */
  timeoutMs?: number;
  /** Wall-clock limit for the whole scan in ms. Default 60000. */
  deadlineMs?: number;
  /** Total response bytes the scan may read. Default 32 MiB. */
  maxTotalBytes?: number;
  /** Hard cap on outbound requests, redirect hops and retries included. Default 250. */
  maxRequests?: number;
  /** Requests in flight. Default 6. */
  maxConcurrent?: number;
  /** Per-response byte cap for pages. Default 2 MiB. */
  maxResponseBytes?: number;
  /** Interior pages to sample. Default 4. */
  interiorPageLimit?: number;
  /** Cancel the scan. The scan then rejects with `AbortedError`, at each phase. */
  signal?: AbortSignal;
  /** Permit non-public addresses. Only for scanning a host you control. */
  allowPrivateAddresses?: boolean;
  /** Restrict every outbound request to these hosts. */
  allowedHosts?: readonly string[];
  /** Override DNS resolution used by the URL policy. */
  resolveDns?: (hostname: string) => Promise<readonly string[]>;
  /** Refuse to run without DNS-based address checks. Default true. */
  requireDns?: boolean;
  /**
   * Connect to the address that the policy validated, which closes DNS rebinding. Default true on
   * Node. Ignored when you supply your own `fetch`.
   */
  pinResolvedAddress?: boolean;
  /** User-Agent for the scanner's own requests. */
  userAgent?: string;
  /**
   * The scan calls this function when it starts a step: the homepage, the
   * other files of the site, the MCP session of `probe`, and each check. The
   * scan does not wait for the function, and an error from it does not stop
   * the scan.
   */
  onProgress?: (progress: ScanProgress) => void;
  /**
   * Hook for a caller that runs a browser: the evidence then shows the WebMCP tools that a page
   * registers at runtime. The scan aborts `signal` at the request timeout, or earlier at the scan
   * deadline, so pass it to your browser calls.
   */
  probePage?: (
    url: string,
    context: { readonly signal: AbortSignal },
  ) => Promise<{ tools?: { name?: string; description?: string }[] } | undefined>;
}

const KNOWN_OPTIONS = [
  'fetch',
  'probe',
  'probeAllowCrossOrigin',
  'probeEndpointHosts',
  'probeCallUnknownTool',
  'uaProbes',
  'timeoutMs',
  'deadlineMs',
  'maxTotalBytes',
  'maxRequests',
  'maxConcurrent',
  'maxResponseBytes',
  'interiorPageLimit',
  'signal',
  'allowPrivateAddresses',
  'allowedHosts',
  'resolveDns',
  'requireDns',
  'pinResolvedAddress',
  'userAgent',
  'onProgress',
  'probePage',
] as const satisfies readonly (keyof ReadinessOptions)[];

const LIMITS = {
  timeoutMs: { fallback: DEFAULT_TIMEOUT_MS, min: 100, max: 120_000 },
  deadlineMs: { fallback: DEFAULT_DEADLINE_MS, min: 1_000, max: 600_000 },
  maxTotalBytes: { fallback: 32 * 1024 * 1024, min: 64 * 1024, max: 512 * 1024 * 1024 },
  maxRequests: { fallback: 250, min: 1, max: 5_000 },
  maxConcurrent: { fallback: 6, min: 1, max: 32 },
  maxResponseBytes: { fallback: DEFAULT_MAX_RESPONSE_BYTES, min: 1024, max: 64 * 1024 * 1024 },
  interiorPageLimit: { fallback: 4, min: 0, max: 20 },
} as const satisfies Record<string, NumberBounds>;

/**
 * The largest per-response cap that the total budget can honour. A body that the budget cuts below
 * its cap is a refusal, so a `maxTotalBytes` below the cap makes the cap
 * `maxTotalBytes / maxConcurrent`.
 */
function affordableResponseCap(requested: number, totalBytes: number, concurrent: number): number {
  if (requested <= totalBytes) return requested;
  const share = Math.floor(totalBytes / concurrent);
  return Math.max(1, Math.min(requested, share));
}

export interface ValidatedOptions {
  readonly resolved: ResolvedReadinessOptions;
  readonly fetchImpl: typeof fetch;
  readonly policy: UrlPolicy;
  readonly signal: AbortSignal | undefined;
  readonly userAgent: string;
  readonly pinResolvedAddress: boolean;
}

function readBoolean(options: JsonRecord, key: string, fallback: boolean): boolean {
  const value = options[key];
  if (value === undefined) return fallback;
  assertBoolean(value, `checkReadiness(options).${key}`);
  return value;
}

function readNumber(options: JsonRecord, key: string, bounds: NumberBounds): number {
  const value = options[key];
  if (value === undefined) return bounds.fallback;
  assertNumberInRange(value, `checkReadiness(options).${key}`, {
    min: bounds.min,
    max: bounds.max,
    integer: true,
  });
  return value;
}

interface NumberBounds {
  readonly fallback: number;
  readonly min: number;
  readonly max: number;
}

function buildPolicy(options: JsonRecord): UrlPolicy {
  const allowedHosts = options['allowedHosts'];
  if (allowedHosts !== undefined) {
    assertStringArray(allowedHosts, 'checkReadiness(options).allowedHosts');
  }
  const resolveDns = options['resolveDns'];
  if (resolveDns !== undefined) assertFunction(resolveDns, 'checkReadiness(options).resolveDns');

  return new UrlPolicy({
    allowPrivateAddresses: readBoolean(options, 'allowPrivateAddresses', false),
    requireDns: readBoolean(options, 'requireDns', true),
    ...(allowedHosts === undefined ? {} : { allowedHosts }),
    ...(resolveDns === undefined ? {} : { resolve: resolveDns as DnsResolver }),
  });
}

function resolveFetch(options: JsonRecord): typeof fetch {
  const fetchOption = options['fetch'];
  if (fetchOption !== undefined) assertFunction(fetchOption, 'checkReadiness(options).fetch');
  const chosen = (fetchOption ?? globalThis.fetch) as typeof fetch | undefined;
  if (typeof chosen !== 'function') {
    throw new TargetUnreachableError(
      'no fetch available. Pass options.fetch, or use a runtime with a global fetch.',
    );
  }
  return chosen;
}

/**
 * The `onProgress` callback behind a function that never throws. The display
 * of the caller is not a part of the scan, so its failure must not change the
 * report. The `catch` on the result is for a callback that returns a promise.
 */
function progressCallback(options: JsonRecord): (progress: ScanProgress) => void {
  const callback = options['onProgress'];
  if (callback === undefined) return () => undefined;
  assertFunction(callback, 'checkReadiness(options).onProgress');
  const notify = callback as (progress: ScanProgress) => unknown;
  return (progress) => {
    try {
      Promise.resolve(notify(progress)).catch(() => undefined);
    } catch {
      // See above.
    }
  };
}

export function validateOptions(input: unknown): ValidatedOptions {
  const options = optionsObject(input, 'checkReadiness(options)');
  assertKnownKeys(options, KNOWN_OPTIONS, 'checkReadiness(options)');

  const probePage = options['probePage'];
  if (probePage !== undefined) assertFunction(probePage, 'checkReadiness(options).probePage');

  const probeEndpointHosts = options['probeEndpointHosts'];
  if (probeEndpointHosts !== undefined) {
    assertStringArray(probeEndpointHosts, 'checkReadiness(options).probeEndpointHosts');
  }

  const userAgent = options['userAgent'];
  if (userAgent !== undefined) {
    assertNonEmptyString(userAgent, 'checkReadiness(options).userAgent');
  }

  const totalBytes = readNumber(options, 'maxTotalBytes', LIMITS.maxTotalBytes);
  const concurrent = readNumber(options, 'maxConcurrent', LIMITS.maxConcurrent);
  const responseBytes = readNumber(options, 'maxResponseBytes', LIMITS.maxResponseBytes);

  const signal = options['signal'];
  if (signal !== undefined && !(signal instanceof AbortSignal)) {
    throw new InvalidArgumentError('checkReadiness(options).signal must be an AbortSignal');
  }

  return {
    fetchImpl: resolveFetch(options),
    policy: buildPolicy(options),
    signal,
    userAgent: userAgent ?? DEFAULT_USER_AGENT,
    // Pinning replaces the transport, so it is off when the caller supplies a fetch.
    pinResolvedAddress:
      readBoolean(options, 'pinResolvedAddress', true) && options['fetch'] === undefined,
    resolved: {
      probe: readBoolean(options, 'probe', false),
      probeAllowCrossOrigin: readBoolean(options, 'probeAllowCrossOrigin', false),
      probeEndpointHosts: (probeEndpointHosts ?? []).map((host) => host.toLowerCase().trim()),
      probeCallUnknownTool: readBoolean(options, 'probeCallUnknownTool', false),
      uaProbes: readBoolean(options, 'uaProbes', true),
      timeoutMs: readNumber(options, 'timeoutMs', LIMITS.timeoutMs),
      deadlineMs: readNumber(options, 'deadlineMs', LIMITS.deadlineMs),
      maxTotalBytes: totalBytes,
      maxRequests: readNumber(options, 'maxRequests', LIMITS.maxRequests),
      maxConcurrent: concurrent,
      maxResponseBytes: affordableResponseCap(responseBytes, totalBytes, concurrent),
      interiorPageLimit: readNumber(options, 'interiorPageLimit', LIMITS.interiorPageLimit),
      homepageOnly: false,
      onProgress: progressCallback(options),
      probePage: (probePage ?? null) as ResolvedReadinessOptions['probePage'],
    },
  };
}
