/**
 * Honeyguide Readiness: the site-level audit. It is a separate entry point because it makes
 * network requests, each through the URL policy and the scan budget in `src/net`.
 *
 * One score, 0-100: core (75 pts) is what every public site needs, extended (25 pts) is
 * agent-specific surfaces, and emerging (up to +5) is adoption of standards too new to require. A check in the
 * emerging bucket has weight 0: its result is in the report only.
 */

import {
  AbortedError,
  BudgetExceededError,
  InvalidArgumentError,
  TargetBlockedError,
  TargetUnreachableError,
  UrlRefusedError,
  errorMessage,
} from '../errors.js';
import type { HoneyguideError } from '../errors.js';
import { ScanBudget } from '../net/budget.js';
import { HttpClient } from '../net/http-client.js';
import type { HttpResponse, RequestFailure } from '../net/http-client.js';
import { createPinnedFetch } from '../net/pinned-fetch.js';
import { NO_ADDRESS_REASONS, UrlPolicy } from '../net/url-policy.js';
import type { DnsResolver } from '../net/url-policy.js';
import type { JsonRecord } from '../validate.js';
import {
  assertBoolean,
  assertFunction,
  assertKnownKeys,
  assertNonEmptyString,
  assertNumberInRange,
  assertStringArray,
  isRecord,
  optionsObject,
} from '../validate.js';
import {
  DEFAULT_USER_AGENT,
  buildOriginContext,
  buildPageContext,
  noteDisabledProbes,
} from './context.js';
import type { OriginContext } from './context.js';
import { commerceChecks } from './checks/commerce.js';
import { contentChecks } from './checks/content.js';
import { discoveryChecks } from './checks/discovery.js';
import { machineContentChecks } from './checks/machine-content.js';
import { protocolChecks } from './checks/protocols.js';
import { securityChecks } from './checks/security.js';
import { classifyAccess, describeBlock } from './bot-protection.js';
import { EMERGING_CAP, collectEmerging } from './emerging.js';
import { GUIDANCE } from './guidance.js';
import { DEFAULT_MAX_RESPONSE_BYTES, TIER_MINIMUM_SCORE } from './limits.js';
import { probeMcpQuality, probeOrigin } from './mcp-probe.js';
import { describeResponse, nowIso } from './support.js';
import type {
  AudienceKey,
  BucketSummary,
  CheckBucket,
  CheckGuidance,
  CheckDefinition,
  CheckId,
  CheckResult,
  CheckStatus,
  CheckVerification,
  EmergingSignal,
  GuidanceEntry,
  Impact,
  PageAccess,
  ProfileScore,
  PageProbeResult,
  ReadinessCheck,
  ReadinessReport,
  ReportBuckets,
  ResolvedReadinessOptions,
  ScanCoverage,
  ScanContext,
  ScanProgress,
  Tier,
} from './types.js';

export type * from './types.js';
export { GUIDANCE } from './guidance.js';
export { EMERGING_CAP, EMERGING_SIGNALS } from './emerging.js';
export { DEFAULT_USER_AGENT } from './context.js';
export { PROBE_USER_AGENTS } from './bots.js';

/** The full check registry. To add a check, add it to the matching category file. */
export const CHECKS: readonly CheckDefinition[] = [
  ...discoveryChecks,
  ...contentChecks,
  ...securityChecks,
  ...machineContentChecks,
  ...protocolChecks,
  ...commerceChecks,
];

/**
 * The version of the scoring. It increases when a weight, a point total, a tier
 * threshold or the pass condition of a check changes, because one site can then
 * get another score with no change on the site.
 */
export const SCORING_VERSION = 2;

/** The points of the core bucket. A test checks that the core weights sum to this value. */
export const CORE_POINTS = 75;
/** The points of the extended bucket. */
export const EXTENDED_POINTS = 25;

/** One tier, with the lowest score that reaches it. */
export interface TierBand {
  readonly minimum: number;
  readonly id: Tier;
  readonly label: string;
}

const NOT_READY: TierBand = { minimum: 0, id: 'not-ready', label: 'Not agent-ready' };

/** Score to named tier, best first. Thresholds are Honeyguide's own calibration. */
export const TIERS: readonly TierBand[] = [
  { minimum: TIER_MINIMUM_SCORE['agent-ready'], id: 'agent-ready', label: 'Agent-ready' },
  { minimum: TIER_MINIMUM_SCORE.operable, id: 'operable', label: 'Operable with friction' },
  { minimum: TIER_MINIMUM_SCORE.struggling, id: 'struggling', label: 'Agents will struggle' },
  NOT_READY,
];

/** The band a score lands in. Always matches, because the last band starts at 0. */
export function tierForScore(score: number): TierBand {
  return TIERS.find((band) => score >= band.minimum) ?? NOT_READY;
}

/** Worst to best. The CLI gate compares tiers by this order, not by score. */
export const TIER_ORDER: readonly Tier[] = ['not-ready', 'struggling', 'operable', 'agent-ready'];

/** Position in `TIER_ORDER`; higher is better. -1 for an unknown tier. */
export function tierRank(tier: string): number {
  return TIER_ORDER.indexOf(tier as Tier);
}

/** The label of a tier for a report. */
export function labelForTier(tier: Tier): string {
  return TIERS.find((band) => band.id === tier)?.label ?? tier;
}

/** The meaning of each impact level. The level comes from the scoring weight of the check. */
export const IMPACT_LEVELS: Readonly<Record<Impact, string>> = {
  high: 'Agents are typically blocked or badly degraded. Fix these before anything else.',
  medium: 'Agents get through, but with friction that costs you answers, traffic or conversions.',
  low: 'Worth doing. An agent can already use the site without it.',
};

/** The impact level of a check, from its weight and its bucket. */
export function checkImpact(weight: number, bucket: CheckBucket): Impact {
  if (bucket === 'core') return weight >= 7 ? 'high' : 'medium';
  return weight >= 3 ? 'medium' : 'low';
}

/** The audiences that get a sub-score, with a label and a meaning. */
export const AUDIENCES: Readonly<Record<AudienceKey, { label: string; meaning: string }>> = {
  ai_search_visibility: {
    label: 'AI search',
    meaning:
      'Assistants that answer questions about you from what they have read: ChatGPT, Perplexity, Google AI Overviews. These checks are about being found, read and quoted correctly.',
  },
  browser_agent_usability: {
    label: 'Browser agents',
    meaning:
      'Agents that open your site and work through it like a person would, clicking and reading as they go. These checks are about whether the page holds up when nobody is looking at it.',
  },
  api_tool_readiness: {
    label: 'Tool agents',
    meaning:
      'Agents that call your API directly instead of driving your website: faster for the customer and far less likely to break. These checks are about whether that route exists and can be found.',
  },
  agentic_commerce: {
    label: 'Shopping agents',
    meaning:
      "Shopping and price agents that compare, choose and buy on a customer's behalf. These checks are about whether your prices and checkout are readable by a machine.",
  },
};

/** Which checks feed each audience sub-score. A check in none is foundational. */
export const PROFILES: Readonly<Record<AudienceKey, readonly CheckId[]>> = {
  ai_search_visibility: idsFor('ai_search_visibility'),
  browser_agent_usability: idsFor('browser_agent_usability'),
  api_tool_readiness: idsFor('api_tool_readiness'),
  agentic_commerce: idsFor('agentic_commerce'),
};

function idsFor(audience: AudienceKey): readonly CheckId[] {
  return CHECKS.filter((check) => check.audiences.includes(audience)).map((check) => check.id);
}

/** The audiences whose sub-score counts this check. */
export function audiencesFor(id: string): readonly AudienceKey[] {
  return CHECKS.find((check) => check.id === id)?.audiences ?? [];
}

/** The options of `checkReadiness`, `scanOrigin` and `scanPage`. */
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
  /** Set false to skip the three AI-user-agent homepage fetches. */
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
   * registers at runtime. The scan aborts `signal` at the deadline, so pass it to your browser
   * calls.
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
] as const;

const LIMITS = {
  timeoutMs: { fallback: 12_000, min: 100, max: 120_000 },
  deadlineMs: { fallback: 60_000, min: 1_000, max: 600_000 },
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

interface ValidatedOptions {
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

function validateOptions(input: unknown): ValidatedOptions {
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
      probeEndpointHosts: probeEndpointHosts ?? [],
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

/** Normalise a bare domain or a URL into an origin. */
export function normaliseSite(site: unknown): string {
  assertNonEmptyString(site, 'checkReadiness(site)');
  const trimmed = site.trim();
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    return new URL(withScheme).origin;
  } catch {
    throw new TargetUnreachableError(
      `"${trimmed}" is not a domain or URL Honeyguide can scan. Try example.com or https://example.com.`,
    );
  }
}

/**
 * Audit a site's agent readiness.
 *
 * @throws {InvalidArgumentError}   an option is the wrong type or out of range
 * @throws {TargetUnreachableError} the homepage could not be fetched at all
 * @throws {TargetBlockedError}     the site answered the scanner with a block or a bot challenge
 * @throws {UrlRefusedError}        the target itself is not a permitted destination
 * @throws {AbortedError}           the caller aborted the scan with `options.signal`
 */
export async function checkReadiness(
  site: string,
  options?: ReadinessOptions,
): Promise<ReadinessReport> {
  const validated = validateOptions(options);
  const origin = normaliseSite(site);
  return withTransport(validated, async (http) => {
    const originContext = await originPhase(http, origin, validated.resolved);
    return pageReport(http, {
      originContext,
      pageUrl: origin,
      resolved: validated.resolved,
      originRequests: 0,
    });
  });
}

/**
 * The origin-level half of a scan, reusable for the pages of one site while its robots.txt,
 * well-known documents and trust pages stay the same.
 *
 * @throws the same errors as `checkReadiness`.
 */
export async function scanOrigin(site: string, options?: ReadinessOptions): Promise<OriginScan> {
  const validated = validateOptions(options);
  const origin = normaliseSite(site);
  return withTransport(validated, async (http) => {
    const context = await originPhase(http, origin, validated.resolved);
    const snapshot = http.budget.snapshot();
    return {
      origin: context.origin,
      finalOrigin: context.finalOrigin,
      checkedAt: nowIso(),
      coverage: {
        pagesSampled: 1 + context.readable.length,
        requestsMade: snapshot.requestsMade,
        bytesRead: snapshot.bytesRead,
        elapsedMs: http.budget.elapsedMs,
      },
      warnings: [...context.warnings, ...rateLimitWarnings(context.rateLimited)],
      context,
      resolved: validated.resolved,
    };
  });
}

/**
 * Audit one page of an origin that `scanOrigin` scanned. `probe`, `uaProbes` and
 * `interiorPageLimit` have no effect here.
 *
 * @throws {InvalidArgumentError} when `url` is not on the scanned origin.
 */
export async function scanPage(
  url: string,
  origin: OriginScan,
  options?: ReadinessOptions,
): Promise<ReadinessReport> {
  const validated = validateOptions(options);
  const pageUrl = pageOn(url, origin.origin);
  const resolved: ResolvedReadinessOptions = {
    ...validated.resolved,
    probe: origin.resolved.probe,
    uaProbes: origin.resolved.uaProbes,
    interiorPageLimit: origin.resolved.interiorPageLimit,
  };
  return withTransport(validated, (http) =>
    pageReport(http, {
      originContext: origin.context,
      pageUrl,
      resolved,
      originRequests: origin.coverage.requestsMade,
    }),
  );
}

/**
 * Run one check on the homepage of a site, to confirm one fix.
 *
 * The scan first sends the request for the homepage only. A check that reads
 * only that page then has its result after one request. A check that needs
 * another file of the site is unmeasured after that step, so the scan runs
 * once more with each request of `checkReadiness`. The result is the result
 * that `checkReadiness` gives for the check. The `probe` option does not apply.
 *
 * @throws {InvalidArgumentError} when no check has the id `checkId`
 * @throws the same errors as `checkReadiness`
 */
export async function verifyCheck(
  site: string,
  checkId: string,
  options?: ReadinessOptions,
): Promise<CheckVerification> {
  const validated = validateOptions(options);
  const origin = normaliseSite(site);
  const position = CHECKS.findIndex((check) => check.id === checkId);
  const definition = CHECKS[position];
  if (definition === undefined) {
    throw new InvalidArgumentError(
      `verifyCheck(checkId): no check has the id ${JSON.stringify(checkId)}. ` +
        `The ids are: ${CHECKS.map((check) => check.id).join(', ')}`,
      { details: { checkId } },
    );
  }

  const run = async (homepageOnly: boolean): Promise<CheckVerification> => {
    const resolved = { ...validated.resolved, probe: false, homepageOnly };
    return withTransport(validated, async (http) => {
      const originContext = await originPhase(http, origin, resolved);
      const page = { url: origin, response: originContext.home };
      const context = buildPageContext(http, originContext, page, resolved);
      resolved.onProgress({
        phase: 'check',
        id: definition.id,
        name: definition.name,
        index: position + 1,
        total: CHECKS.length,
      });
      return {
        site: origin,
        finalUrl: new URL(originContext.home.url).href,
        check: unreadPage(context, definition) ?? (await runOneCheck(context, definition)),
        requestsMade: http.budget.snapshot().requestsMade,
      };
    });
  };

  const quick = await run(true);
  if (quick.check.unmeasured !== true) return quick;
  const full = await run(false);
  return { ...full, requestsMade: quick.requestsMade + full.requestsMade };
}

/** The result of `scanOrigin`: the reusable half of a scan. */
export interface OriginScan {
  readonly origin: string;
  /** The origin of the final homepage URL, which can differ (apex to www). */
  readonly finalOrigin: string;
  readonly checkedAt: string;
  readonly coverage: Pick<
    ScanCoverage,
    'pagesSampled' | 'requestsMade' | 'bytesRead' | 'elapsedMs'
  >;
  readonly warnings: readonly string[];
  /** @internal The material `scanPage` reads. Treat as opaque. */
  readonly context: OriginContext;
  /** @internal */
  readonly resolved: ResolvedReadinessOptions;
}

function pageOn(url: unknown, origin: string): string {
  assertNonEmptyString(url, 'scanPage(url)');
  let parsed: URL;
  try {
    parsed = new URL(url.trim(), `${origin}/`);
  } catch {
    throw new InvalidArgumentError(`scanPage(url) is not a URL: ${JSON.stringify(url)}`);
  }
  if (parsed.origin !== origin) {
    throw new InvalidArgumentError(
      `scanPage(url) must be on ${origin}; ${parsed.origin} is a different origin, so scan it with scanOrigin first`,
    );
  }
  parsed.hash = '';
  return parsed.toString().replace(/\/$/, (slash) => (parsed.pathname === '/' ? '' : slash));
}

/**
 * Build the transport, budget and client for one call, and close the transport at the end. The
 * signal of the caller decides whether the scan was aborted: a transport can hide the abort reason.
 */
async function withTransport<T>(
  validated: ValidatedOptions,
  work: (http: HttpClient) => Promise<T>,
): Promise<T> {
  const { resolved, fetchImpl, policy, signal, userAgent, pinResolvedAddress } = validated;
  const pinned = pinResolvedAddress
    ? await createPinnedFetch({ policy, connectTimeoutMs: resolved.timeoutMs })
    : null;
  const budget = new ScanBudget({
    deadlineMs: resolved.deadlineMs,
    maxTotalBytes: resolved.maxTotalBytes,
    maxRequests: resolved.maxRequests,
    ...(signal === undefined ? {} : { signal }),
  });
  const http = new HttpClient({
    fetchImpl: pinned?.fetch ?? fetchImpl,
    policy,
    budget,
    userAgent,
    requestTimeoutMs: resolved.timeoutMs,
    maxConcurrent: resolved.maxConcurrent,
    defaultMaxBytes: resolved.maxResponseBytes,
  });
  const outcome = await work(http).then(
    (data) => ({ ok: true as const, data }),
    (error: unknown) => ({ ok: false as const, error }),
  );
  const aborted = budget.aborted;
  await pinned?.close();
  if (aborted) throw new AbortedError();
  if (!outcome.ok) throw outcome.error;
  return outcome.data;
}

async function originPhase(
  http: HttpClient,
  origin: string,
  resolved: ResolvedReadinessOptions,
): Promise<OriginContext> {
  resolved.onProgress({ phase: 'homepage' });
  const context = await buildOriginContext(http, origin, resolved);
  if ('reached' in context) {
    if (context.gate !== undefined) throw gateError(origin, context.home, context.gate);
    rejectUnreadable(context.home, context.homeAccess, { origin });
  }
  const rateLimitedBefore = http.rateLimited;
  await runOriginProbes(http, context, resolved);
  context.rateLimited += http.rateLimited - rateLimitedBefore;
  return context;
}

async function runOriginProbes(
  http: HttpClient,
  context: OriginContext,
  resolved: ResolvedReadinessOptions,
): Promise<void> {
  const homepage = buildPageContext(
    http,
    context,
    { url: context.origin, response: context.home },
    resolved,
  );

  // This run puts the check-time responses about the origin in its memo, so a page scan sends one
  // request.
  await Promise.all(
    CHECKS.filter((check) => check.probesOrigin === true).map(async (definition) => {
      try {
        await definition.run(homepage);
      } catch {
        // The page scan runs the check again and reports the failure.
      }
    }),
  );

  if (!resolved.probe) return;
  if (probeOrigin(homepage) !== context.finalOrigin) {
    context.warnings.push(
      `the homepage redirected to another site (${new URL(context.finalOrigin).host}), so the MCP probe ` +
        `stayed on ${new URL(context.origin).host}: pass probeEndpointHosts or --probe-cross-origin to probe it`,
    );
  }
  resolved.onProgress({ phase: 'probe' });
  try {
    context.mcpReport = await probeMcpQuality(homepage);
  } catch (error) {
    context.warnings.push(`the MCP probe did not complete: ${errorMessage(error)}`);
  }
}

interface PageScan {
  readonly originContext: OriginContext;
  readonly pageUrl: string;
  readonly resolved: ResolvedReadinessOptions;
  /** The requests of the origin scan, so a page report states the full cost. */
  readonly originRequests: number;
}

async function pageReport(http: HttpClient, scan: PageScan): Promise<ReadinessReport> {
  const { originContext, pageUrl, resolved, originRequests } = scan;
  const isHomepage = pageUrl === originContext.origin;
  // `checkReadiness` runs both phases on this client, so the counter already holds the 429s of the
  // origin.
  const rateLimitedBefore = http.rateLimited;
  const response = isHomepage
    ? originContext.home
    : await http.get(pageUrl, { maxBytes: resolved.maxResponseBytes });
  const context = buildPageContext(http, originContext, { url: pageUrl, response }, resolved);
  // The origin checks alone pass the two-thirds rule, so a blocked page would get a score. Before
  // the checks, because some of them send requests.
  assertReadable(response, classifyAccess(response, context.document.text.length), {
    origin: originContext.origin,
    ...(isHomepage ? {} : { page: pageUrl }),
  });

  const checks = await runChecks(context);
  await runPageProbe(context);

  noteExhaustedBudget(context);
  noteRefusedRequests(context);
  context.warnings.push(
    ...rateLimitWarnings(originContext.rateLimited + http.rateLimited - rateLimitedBefore),
  );
  noteDisabledProbes(context);
  assertSomethingMeasured(context, checks);
  assertEnoughMeasured(context, checks);

  const emerging = collectEmerging(context);
  const buckets = scoreBuckets(checks, emerging);
  const score = Math.min(
    100,
    roundToTenth(buckets.core.earned + buckets.extended.earned + buckets.emerging.points),
  );
  const { tier, label, tierNote } = applyTier(score, checks);
  const snapshot = http.budget.snapshot();

  return {
    version: 1,
    scoringVersion: SCORING_VERSION,
    site: originContext.origin,
    finalUrl: new URL(response.url).href,
    ...(isHomepage ? {} : { page: pageUrl }),
    checkedAt: nowIso(),
    access: 'ok',
    score,
    tier,
    label,
    ...(tierNote === null ? {} : { tierNote }),
    warnings: context.warnings,
    coverage: {
      checks: CHECKS.length,
      pagesSampled: 1 + context.interiorPages.length,
      unmeasured: checks.filter((check) => check.unmeasured === true).length,
      requestsMade: snapshot.requestsMade + originRequests,
      bytesRead: snapshot.bytesRead,
      elapsedMs: http.budget.elapsedMs,
    },
    buckets,
    checks,
    profiles: computeProfiles(checks),
    ...(context.mcpReport === null ? {} : { mcp: context.mcpReport }),
  };
}

/**
 * With each check `na`, the report would give score 0 to a site that the scan did not measure. A
 * backstop: `assertReadable` rejects a homepage that did not answer.
 */
function assertSomethingMeasured(context: ScanContext, checks: readonly ReadinessCheck[]): void {
  if (checks.some((check) => check.status !== 'na')) return;
  const reason = context.budget.exhaustionReason ?? 'no check could be completed';
  throw new BudgetExceededError(
    `scanned ${context.origin} but measured nothing: ${reason}. ` +
      'Raise maxRequests/deadlineMs, or scan again.',
    { details: { origin: context.origin, checks: checks.length } },
  );
}

/**
 * The share of the weight that a scan must measure. Below it, a small sample scales to 100 and
 * scores higher than a full scan. Two thirds still accepts a scan that lost a few checks.
 */
const MIN_MEASURED_WEIGHT = 2 / 3;

function assertEnoughMeasured(context: ScanContext, checks: readonly ReadinessCheck[]): void {
  const applicable = checks.filter((check) => !isInapplicable(check));
  const total = applicable.reduce((sum, check) => sum + check.weight, 0);
  const measured = applicable
    .filter((check) => check.unmeasured !== true)
    .reduce((sum, check) => sum + check.weight, 0);
  if (total === 0 || measured / total >= MIN_MEASURED_WEIGHT) return;

  const percent = Math.round((measured / total) * 100);
  const shortfall =
    `scanned ${context.origin} but measured only ${percent}% of the applicable checks by weight` +
    ': a score from what is left would not describe the site.';
  const details = { origin: context.origin, measuredWeight: measured, applicableWeight: total };

  // The advice must match the cause: "raise maxRequests" for an origin that stopped answering makes
  // a caller that retries loop.
  const spent = context.budget.exhaustionReason;
  if (spent !== null) {
    throw new BudgetExceededError(
      `${shortfall} ${spent}. Raise maxRequests/deadlineMs/maxTotalBytes, or scan again.`,
      { details },
    );
  }
  throw new TargetUnreachableError(
    `${shortfall} Too many requests to ${context.origin} went unanswered. ` +
      'Check the domain, or scan again when it is responding.',
    { details },
  );
}

/** A page that the scanner cannot fetch, or that answers with a block, is not a scan result. */
function assertReadable(
  response: HttpResponse,
  verdict: PageAccess,
  details: { readonly origin: string; readonly page?: string },
): void {
  if (verdict.access !== 'ok') rejectUnreadable(response, verdict, details);
}

function rejectUnreadable(
  response: HttpResponse,
  verdict: PageAccess,
  details: { readonly origin: string; readonly page?: string },
): never {
  const target = details.page ?? details.origin;
  if (verdict.access === 'unreachable') assertResponseReachable(response, target);
  throw blockedError(target, verdict, details);
}

function blockedError(
  target: string,
  verdict: PageAccess,
  details: Readonly<Record<string, unknown>>,
): TargetBlockedError {
  const access = verdict.access === 'challenged' ? 'challenged' : 'forbidden';
  return new TargetBlockedError(
    { access, status: verdict.status, vendor: verdict.vendor },
    `could not scan ${target}: the site answered the scanner with ${describeBlock(verdict)}. ` +
      'A score needs a page that the scanner can read.',
    { details },
  );
}

function assertResponseReachable(home: HttpResponse, target: string): never {
  const failure = home.failure;
  const reason = failure?.message ?? 'network error';

  if (failure?.kind === 'budget') {
    // A backstop: `affordableResponseCap` keeps the cap of the homepage inside the budget.
    throw new BudgetExceededError(
      `could not read ${target} within the scan budget (${reason}). ` +
        'Raise maxTotalBytes/maxResponseBytes, or scan again.',
      { details: { origin: target } },
    );
  }

  if (failure?.kind === 'refused') throw refusalError(failure, target);
  const kind = failure?.kind ?? 'network';
  throw new TargetUnreachableError(unreachableMessage(kind, target, reason), {
    details: { origin: target, kind, access: 'unreachable' },
  });
}

function refusalError(failure: RequestFailure, target: string): HoneyguideError {
  if (NO_ADDRESS_REASONS.has(failure.reason ?? '')) {
    return new TargetUnreachableError(unreachableMessage('dns', target, failure.message), {
      details: { origin: target, kind: 'dns', access: 'unreachable' },
    });
  }
  return new UrlRefusedError(
    failure.reason ?? 'refused',
    `will not scan ${target}: ${failure.message}`,
    { details: { origin: target } },
  );
}

function unreachableMessage(kind: string, target: string, reason: string): string {
  if (kind === 'rate-limited') return `could not scan ${target}: ${reason}. Scan again later.`;
  // The request went out. A site that drops automated requests gives this result.
  if (kind === 'timeout') {
    return `could not scan ${target}: the site does not answer automated requests (${reason})`;
  }
  return `could not reach ${target} (${reason}): check the domain and try again`;
}

/** A consent or login page on another site is not the site. The site answered, so it is a block. */
function gateError(origin: string, home: HttpResponse, host: string): TargetBlockedError {
  return new TargetBlockedError(
    { access: 'challenged', status: home.status, vendor: null },
    `could not scan ${origin}: the homepage redirected to ${host} with the address of the site ` +
      'as the place to return to, as a consent or login page does. ' +
      'A score needs a page of the site that the scanner can read.',
    { details: { origin, kind: 'gate', host } },
  );
}

const VALID_STATUSES: ReadonlySet<string> = new Set(['pass', 'partial', 'fail', 'na']);

/**
 * The checks that grade only the HTML of the page. A page that does not answer
 * with HTTP 2xx gives them an error page, and an agent gets that page too.
 */
const PAGE_HTML_CHECKS: ReadonlySet<CheckId> = new Set<CheckId>([
  'meta-robots-indexable',
  'document-metadata',
  'heading-hierarchy',
  'semantic-landmarks',
  'link-text-quality',
  'img-alt-coverage',
  'json-ld',
  'high-value-schema',
  'org-schema-completeness',
  'content-freshness',
]);

function isCheckResult(value: unknown): value is CheckResult {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as { status?: unknown; evidence?: unknown };
  return (
    typeof candidate.status === 'string' &&
    VALID_STATUSES.has(candidate.status) &&
    typeof candidate.evidence === 'string'
  );
}

async function runChecks(context: ScanContext): Promise<ReadinessCheck[]> {
  const results: ReadinessCheck[] = [];
  for (const [position, definition] of CHECKS.entries()) {
    context.options.onProgress({
      phase: 'check',
      id: definition.id,
      name: definition.name,
      index: position + 1,
      total: CHECKS.length,
    });
    results.push(unreadPage(context, definition) ?? (await runOneCheck(context, definition)));
  }
  return results;
}

/** The result of a check that grades the HTML of a page that gave no HTML, or null. */
function unreadPage(context: ScanContext, definition: CheckDefinition): ReadinessCheck | null {
  if (context.page.ok || !PAGE_HTML_CHECKS.has(definition.id)) return null;
  const evidence = `${describeResponse(context.page)}, so the scanner did not read its HTML`;
  return buildCheck(definition, { status: 'fail', evidence }, false);
}

/**
 * Run a check. A check that cannot run is `na` and `unmeasured`, never `fail`. A spent budget does
 * not stop the checks that read only the homepage, so the check runs, and is unmeasured only if the
 * budget refused one of its requests.
 */
async function runOneCheck(
  context: ScanContext,
  definition: CheckDefinition,
): Promise<ReadinessCheck> {
  const refusalsBefore = context.budget.refusals;
  context.access.reset();

  let result: CheckResult;
  try {
    const raw: unknown = await definition.run(context);
    if (!isCheckResult(raw)) {
      throw new TypeError(`check returned ${typeof raw} instead of a { status, evidence } result`);
    }
    result = raw;
  } catch (error) {
    const exhausted = context.budget.exhaustionReason;
    if (exhausted !== null) {
      return buildCheck(definition, { status: 'na', evidence: `not measured: ${exhausted}` }, true);
    }
    const reason = errorMessage(error);
    context.warnings.push(`${definition.id} could not be measured: ${reason}`);
    return buildCheck(definition, { status: 'na', evidence: `not measured: ${reason}` }, true);
  }

  if (context.access.touched() || context.budget.refusals > refusalsBefore) {
    const reason =
      context.budget.exhaustionReason ??
      context.access.reason() ??
      'a request this check needed was not sent';
    return buildCheck(definition, { status: 'na', evidence: `not measured: ${reason}` }, true);
  }
  return buildCheck(definition, result, result.unmeasured === true);
}

function buildCheck(
  definition: CheckDefinition,
  result: CheckResult,
  unmeasured: boolean,
): ReadinessCheck {
  const guidance = GUIDANCE[definition.id];
  return {
    id: definition.id,
    name: definition.name,
    category: definition.category,
    bucket: definition.bucket,
    weight: definition.weight,
    impact: checkImpact(definition.weight, definition.bucket),
    audiences: definition.audiences,
    standards: guidance.standards,
    wcag: guidance.wcag ?? null,
    status: result.status,
    evidence: result.evidence,
    ...(unmeasured ? { unmeasured: true } : {}),
    ...advice(definition, result, guidance),
  };
}

/** The parts of a check that tell the user what to fix. A `na` check has none. */
function advice(
  definition: CheckDefinition,
  result: CheckResult,
  guidance: GuidanceEntry,
): Partial<Pick<ReadinessCheck, 'problem' | 'remediation' | 'guidance'>> {
  const { status } = result;
  if (status !== 'fail' && status !== 'partial') return {};
  return {
    problem: result.problem ?? problemFor(status, guidance),
    remediation: definition.remediation,
    guidance: fixSteps(guidance),
  };
}

/** A partial result is not a failure: a site with no robots.txt allows crawlers by default. */
function problemFor(status: CheckStatus, guidance: GuidanceEntry): string {
  if (status === 'partial' && guidance.partialProblem !== undefined) {
    return guidance.partialProblem;
  }
  return guidance.problem;
}

function fixSteps(guidance: GuidanceEntry): CheckGuidance {
  return {
    meaning: guidance.meaning,
    steps: guidance.steps,
    ...(guidance.good === undefined ? {} : { good: guidance.good }),
    ...(guidance.bad === undefined ? {} : { bad: guidance.bad }),
    ...(guidance.docs === undefined ? {} : { docs: guidance.docs }),
  };
}

async function runPageProbe(context: ScanContext): Promise<void> {
  const hook = context.options.probePage;
  if (hook === null) return;
  try {
    // No request timeout covers the browser of the caller, so the scan deadline limits the wait.
    const limitMs = context.options.timeoutMs;
    using request = context.budget.signalForRequest(limitMs);
    const probed = await context.budget.race(
      hook(context.origin, { signal: request.signal }),
      'probePage hook',
      limitMs,
    );
    context.pageProbe = asPageProbe(probed, context.warnings);
  } catch (error) {
    context.warnings.push(`the supplied probePage hook failed: ${errorMessage(error)}`);
    context.pageProbe = null;
  }
}

/** The result of the browser hook, validated: a malformed result counts as no result. */
function asPageProbe(value: unknown, warnings: string[]): PageProbeResult | null {
  if (value === undefined || value === null) return null;
  if (!isRecord(value)) {
    warnings.push('the supplied probePage hook did not return an object: ignoring it');
    return null;
  }
  const tools = value['tools'];
  if (tools === undefined) return { tools: [] };
  if (!Array.isArray(tools)) {
    warnings.push('the supplied probePage hook returned a non-array `tools`: ignoring it');
    return null;
  }
  return { tools: tools.filter(isRecord).map(toProbedTool) };
}

function toProbedTool(tool: Record<string, unknown>): { name?: string; description?: string } {
  return {
    ...(typeof tool['name'] === 'string' ? { name: tool['name'] } : {}),
    ...(typeof tool['description'] === 'string' ? { description: tool['description'] } : {}),
  };
}

function noteExhaustedBudget(context: ScanContext): void {
  const reason = context.budget.exhaustionReason;
  if (reason === null) return;
  context.warnings.push(
    `the scan stopped early because ${reason}: some evidence may be incomplete`,
  );
}

/** A scan that refused requests says so: an abandoned origin, or a refused destination. */
function noteRefusedRequests(context: ScanContext): void {
  if (context.budget.refusals === 0) return;
  if (context.budget.exhaustionReason !== null) return;
  context.warnings.push(
    `${context.budget.refusals} request(s) were not sent (an unreachable origin, ` +
      'or a destination the URL policy refused): the checks that needed them are unmeasured',
  );
}

function rateLimitWarnings(count: number): string[] {
  if (count === 0) return [];
  return [
    `${count} request(s) were rate limited (HTTP 429) and got no answer within the retry ` +
      'policy: the checks that needed them are unmeasured',
  ];
}

function creditFor(check: ReadinessCheck): number {
  if (check.status === 'pass') return check.weight;
  if (check.status === 'partial') return check.weight / 2;
  return 0;
}

/** A check that did not apply. An unmeasured check is also `na`, but its score counts as zero. */
function isInapplicable(check: ReadinessCheck): boolean {
  return check.status === 'na' && check.unmeasured !== true;
}

/** Score one bucket. An unmeasured check counts as zero, so a partial scan never scores higher. */
function summariseBucket(
  checks: readonly ReadinessCheck[],
  bucket: CheckBucket,
  points: number,
): BucketSummary {
  const inBucket = checks.filter((check) => check.bucket === bucket);
  const counted = inBucket.filter((check) => !isInapplicable(check));
  const { weight: available, earned, unmeasured } = tally(counted);

  return {
    earned: available === 0 ? 0 : roundToTenth((earned / available) * points),
    available: points,
    passing: counted.filter((check) => check.status === 'pass').length,
    total: counted.length - unmeasured,
    ...(unmeasured === 0 ? {} : { unmeasured }),
    notApplicable: inBucket.filter((check) => isInapplicable(check)).length,
  };
}

/** The summary of each bucket of a report. */
export function scoreBuckets(
  checks: readonly ReadinessCheck[],
  emerging: readonly EmergingSignal[],
): ReportBuckets {
  return {
    core: summariseBucket(checks, 'core', CORE_POINTS),
    extended: summariseBucket(checks, 'extended', EXTENDED_POINTS),
    emerging: {
      points: Math.min(EMERGING_CAP, emerging.length),
      max: EMERGING_CAP,
      signals: emerging,
    },
  };
}

/** The readable floor: a site that an agent can reach and read is never below `operable`. */
function applyTier(
  score: number,
  checks: readonly ReadinessCheck[],
): { tier: Tier; label: string; tierNote: string | null } {
  const band = tierForScore(score);
  if (band.id !== 'struggling' && band.id !== 'not-ready') {
    return { tier: band.id, label: band.label, tierNote: null };
  }

  const statusOf = (id: CheckId): CheckStatus | undefined =>
    checks.find((check) => check.id === id)?.status;
  const renderStatus = statusOf('server-rendered-content');
  // Each clause must be measured and must pass: `--no-ua-probes` makes `agent-ua-reachability`
  // `na`.
  const readable =
    statusOf('http-accessibility') === 'pass' &&
    statusOf('agent-ua-reachability') === 'pass' &&
    statusOf('redirect-hygiene') === 'pass' &&
    (renderStatus === 'pass' || renderStatus === 'partial');

  if (!readable) return { tier: band.id, label: band.label, tierNote: null };
  return {
    tier: 'operable',
    label: labelForTier('operable'),
    tierNote:
      'readable floor: the site is reachable and server-rendered, so agents can use it today: the score reflects missing agent surfaces, not broken access',
  };
}

function computeProfiles(
  checks: readonly ReadinessCheck[],
): Readonly<Record<AudienceKey, ProfileScore>> {
  const byId = new Map(checks.map((check) => [check.id, check]));
  const entries = (Object.keys(PROFILES) as AudienceKey[]).map((audience) => {
    const counted = PROFILES[audience]
      .map((id) => byId.get(id))
      .filter(
        (check): check is ReadinessCheck =>
          check !== undefined && check.bucket !== 'emerging' && !isInapplicable(check),
      );
    if (counted.length === 0) return [audience, { score: null, applicable: 0 }] as const;

    const { weight, earned, unmeasured } = tally(counted);
    return [
      audience,
      {
        score: Math.round((earned / weight) * 100),
        applicable: counted.length - unmeasured,
        ...(unmeasured === 0 ? {} : { unmeasured }),
      },
    ] as const;
  });
  return Object.fromEntries(entries) as Readonly<Record<AudienceKey, ProfileScore>>;
}

interface Tally {
  readonly weight: number;
  readonly earned: number;
  readonly unmeasured: number;
}

function tally(counted: readonly ReadinessCheck[]): Tally {
  return {
    weight: counted.reduce((total, check) => total + check.weight, 0),
    earned: counted.reduce((total, check) => total + creditFor(check), 0),
    unmeasured: counted.filter((check) => check.unmeasured === true).length,
  };
}

function roundToTenth(value: number): number {
  return Math.round(value * 10) / 10;
}
