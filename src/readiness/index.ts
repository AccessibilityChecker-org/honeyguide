/**
 * Honeyguide Readiness: the site-level companion to the DOM engine.
 *
 * The DOM engine asks "can an agent OPERATE this page?" against a real
 * document. This module asks "can an agent FIND, READ and SPEAK TO this site?":
 * crawler access (declared and behavioural), server-rendered content,
 * machine-readable documents, agent protocols and transport trust.
 *
 * It is a separate entry point (`honeyguide/readiness`) because, unlike the
 * pure-DOM core, it makes NETWORK REQUESTS. Every one of them goes through the
 * URL policy and the scan budget in `src/net`, so a scan has a bounded
 * deadline, a bounded number of requests, a bounded number of bytes, and cannot
 * be steered into a private network by the site it is scanning.
 *
 * SCORING: one score, 0-100, in three parts.
 *   core     (75 pts) what every public site needs for agents to reach and read
 *            it. Per-check weights sum to 75, which a test enforces.
 *   extended (25 pts) agent-specific surfaces. A check that does not APPLY is
 *            `na` and is excluded from the denominator, so inapplicable checks
 *            never penalise.
 *   emerging (up to +5) adoption of standards too new to require.
 *
 * The score maps to a named TIER rather than a letter grade, because the tiers
 * say what actually happens.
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
import { probeMcpQuality, probeOrigin } from './mcp-probe.js';
import { nowIso } from './support.js';
import type {
  AudienceKey,
  BucketSummary,
  CheckBucket,
  CheckGuidance,
  CheckDefinition,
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
export const SCORING_VERSION = 1;

export const CORE_POINTS = 75;
export const EXTENDED_POINTS = 25;

export interface TierBand {
  /** Lowest score in this band. */
  readonly minimum: number;
  readonly id: Tier;
  readonly label: string;
}

const NOT_READY: TierBand = { minimum: 0, id: 'not-ready', label: 'Not agent-ready' };

/** Score to named tier, best first. Thresholds are Honeyguide's own calibration. */
export const TIERS: readonly TierBand[] = [
  { minimum: 85, id: 'agent-ready', label: 'Agent-ready' },
  { minimum: 65, id: 'operable', label: 'Operable with friction' },
  { minimum: 40, id: 'struggling', label: 'Agents will struggle' },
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

export function labelForTier(tier: Tier): string {
  return TIERS.find((band) => band.id === tier)?.label ?? tier;
}

/**
 * What a check's impact level means. Derived from the scoring weight rather
 * than judged separately, so severity and score can never disagree: ordering a
 * work list by impact is ordering it by what moves the score most.
 */
export const IMPACT_LEVELS: Readonly<Record<Impact, string>> = {
  high: 'Agents are typically blocked or badly degraded. Fix these before anything else.',
  medium: 'Agents get through, but with friction that costs you answers, traffic or conversions.',
  low: 'Worth doing. An agent can already use the site without it.',
};

/** Impact restated from the check's own weight and bucket. */
export function checkImpact(weight: number, bucket: CheckBucket): Impact {
  if (bucket === 'core') return weight >= 7 ? 'high' : 'medium';
  return weight >= 3 ? 'medium' : 'low';
}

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
export const PROFILES: Readonly<Record<AudienceKey, readonly string[]>> = {
  ai_search_visibility: [
    'http-accessibility',
    'meta-robots-indexable',
    'ai-crawler-access',
    'sitemap',
    'document-metadata',
    'content-freshness',
    'json-ld',
    'high-value-schema',
    'org-schema-completeness',
    'llms-txt',
    'llms-quality',
    'markdown-negotiation',
  ],
  browser_agent_usability: [
    'agent-ua-reachability',
    'server-rendered-content',
    'interior-pages-render',
    'heading-hierarchy',
    'semantic-landmarks',
    'link-text-quality',
    'img-alt-coverage',
    'redirect-hygiene',
    'agent-friendly-404',
    'context-budget',
  ],
  api_tool_readiness: [
    'openapi-spec',
    'openapi-quality',
    'oauth-discovery',
    'scoped-permissions',
    'json-error-responses',
    'mcp-discovery',
    'a2a-agent-card',
    'agents-json',
  ],
  agentic_commerce: ['commerce-protocol', 'cart-reachable', 'pricing-discoverable'],
};

export function audiencesFor(id: string): AudienceKey[] {
  return (Object.keys(PROFILES) as AudienceKey[]).filter((key) => PROFILES[key].includes(id));
}

// ---------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------

export interface ReadinessOptions {
  /** fetch implementation. Defaults to the global. Inject for tests. */
  fetch?: typeof fetch;
  /** Run ACTIVE protocol probes (a live MCP session). Default false. */
  probe?: boolean;
  /**
   * Allow the MCP probe to contact endpoints on other origins that the TARGET's
   * own documents named. Off by default: a site's manifest should not be able
   * to choose who your scanner talks to.
   */
  probeAllowCrossOrigin?: boolean;
  /**
   * Exact hostnames whose cross-origin MCP endpoints the probe may contact when
   * the target's own documents name them. More precise than
   * `probeAllowCrossOrigin`, and the one to reach for first.
   */
  probeEndpointHosts?: readonly string[];
  /**
   * Let the probe call a nonexistent tool to grade the server's error contract.
   * Off by default: a conforming server rejects it harmlessly, but conformance
   * is an assumption about someone else's server.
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
   * Connect to the address the policy validated, closing the gap between the
   * check and the connection (DNS rebinding). Default true on Node.
   *
   * Set false to use the platform `fetch`, which resolves the name a second
   * time. Ignored when you supply your own `fetch`: that transport is yours.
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
   * Hook for a caller that already runs a browser. Honeyguide never launches
   * one. Supply this and runtime-registered WebMCP tools appear in the
   * evidence; omit it and the evidence says that blind spot out loud.
   *
   * The scan deadline bounds how long the REPORT waits for the hook, not the
   * hook itself: no library can cancel a caller's promise. `signal` is aborted
   * when the deadline passes -- pass it to your browser's navigation and
   * evaluation calls, or a hung page keeps the process alive after the report.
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

/** Default, minimum and maximum for every numeric option, in one table. */
const LIMITS = {
  timeoutMs: { fallback: 12_000, min: 100, max: 120_000 },
  deadlineMs: { fallback: 60_000, min: 1_000, max: 600_000 },
  maxTotalBytes: { fallback: 32 * 1024 * 1024, min: 64 * 1024, max: 512 * 1024 * 1024 },
  maxRequests: { fallback: 250, min: 1, max: 5_000 },
  maxConcurrent: { fallback: 6, min: 1, max: 32 },
  maxResponseBytes: { fallback: 2 * 1024 * 1024, min: 1024, max: 64 * 1024 * 1024 },
  interiorPageLimit: { fallback: 4, min: 0, max: 20 },
} as const satisfies Record<string, NumberBounds>;

/**
 * The largest per-response cap the total budget can actually honour.
 *
 * A response reserves its CAP before reading, which is what makes the budget
 * safe when several reads are in flight. It also means that with
 * `maxTotalBytes` below `maxConcurrent * maxResponseBytes`, the first request
 * claims everything and the rest are granted less than they asked for — which
 * is a refusal rather than a silently short body, so a small total budget
 * refused nearly every request while leaving most of itself unspent.
 *
 * Lowering the cap to a share the budget can honour spends it instead — but
 * only when the total budget genuinely cannot cover one full response.
 * Clamping to `total / concurrent` unconditionally truncated pages that fit
 * comfortably: 4 MiB total with a 2 MiB cap became a 699 KiB cap, and a 1 MiB
 * homepage that used to be read whole came back in part.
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

/** Validate everything the caller may pass through the URL policy's options. */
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

  // Read once each: the response cap is derived from these two, and reading
  // them twice in the same expression is how a later change to one gets missed.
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
    // A caller-supplied fetch is theirs to control; pinning replaces the
    // transport, so the two options would contradict each other.
    // On by default: without it the address the policy approved and the
    // address the socket reaches are two separate DNS answers, which is the
    // DNS-rebinding gap. Off only when the caller supplies the transport.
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

// ---------------------------------------------------------------------------
// The scan
// ---------------------------------------------------------------------------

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
 * The origin-level half of a scan, reusable across the pages of one site.
 *
 * `checkReadiness` is `scanOrigin` followed by `scanPage` on the homepage,
 * sharing one budget. A scanner that audits many pages of one site should call
 * `scanOrigin` once per site and `scanPage` per page: the origin scan makes
 * the forty-odd requests, a page scan makes one. Hold the result for as long
 * as the site's robots.txt, well-known documents and trust pages can be
 * assumed unchanged -- minutes to hours, a product decision, not the library's.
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
 * Audit one page of an origin that `scanOrigin` has already scanned.
 *
 * One request for the page itself (none when it is the homepage the origin
 * scan already fetched), plus whatever the checks probe for that page. The
 * site-level material -- robots, sitemap, well-known documents, trust pages,
 * user-agent probes, interior sample, MCP probe -- is the origin scan's, so
 * the origin-level options that produced it (`probe`, `uaProbes`,
 * `interiorPageLimit`) are the origin scan's too, whatever is passed here.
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
        check: await runOneCheck(context, definition),
        requestsMade: http.budget.snapshot().requestsMade,
      };
    });
  };

  const quick = await run(true);
  if (quick.check.unmeasured !== true) return quick;
  const full = await run(false);
  return { ...full, requestsMade: quick.requestsMade + full.requestsMade };
}

/** What `scanOrigin` returns: the reusable half of a scan, with a little about how it went. */
export interface OriginScan {
  readonly origin: string;
  /** Where the homepage actually landed, which may differ (apex to www). */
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

/** An absolute URL on the scanned origin, or an error that says which origin was expected. */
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
 * Build the transport, budget and client for one call, and close the transport
 * however the call ends, so a rejected scan does not leave sockets holding the
 * process open.
 *
 * The signal of the caller decides here whether the scan was aborted, not the
 * failure of one request: a transport can hide the abort reason, and a late
 * abort leaves a report.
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

/** The origin fan-out, plus the MCP probe when asked for: everything a page scan reuses. */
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

/** The origin-level requests that checks and the MCP probe make after the fan-out. */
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

  // Three checks make requests of their own at check time, and those requests
  // are about the origin, not the page: whether llms.txt's links resolve, what
  // an unknown API path returns, whether /api/mcp speaks JSON-RPC. Running them
  // here fills the origin's memo, so an origin scan really is every
  // origin-level request and a page scan really is one. The verdicts are
  // discarded; each page scan recomputes them from the memoised responses.
  await Promise.all(
    ORIGIN_PROBING_CHECKS.map(async (id) => {
      const definition = CHECKS.find((check) => check.id === id);
      try {
        await definition?.run(homepage);
      } catch {
        // The real run reports it; this pass only warms the memo.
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
  // The MCP suite is score-neutral except for the single mcp-quality emerging
  // signal, so a scan scores the same with and without --probe.
  resolved.onProgress({ phase: 'probe' });
  try {
    context.mcpReport = await probeMcpQuality(homepage);
  } catch (error) {
    context.warnings.push(`the MCP probe did not complete: ${errorMessage(error)}`);
  }
}

/** Checks whose check-time requests are origin facts. See `originPhase`. */
const ORIGIN_PROBING_CHECKS = ['llms-quality', 'json-error-responses', 'mcp-discovery'] as const;

interface PageScan {
  readonly originContext: OriginContext;
  readonly pageUrl: string;
  readonly resolved: ResolvedReadinessOptions;
  /** Requests the origin scan already made, so a page report never understates cost. */
  readonly originRequests: number;
}

/** Audit one page against an origin's material and score it. */
async function pageReport(http: HttpClient, scan: PageScan): Promise<ReadinessReport> {
  const { originContext, pageUrl, resolved, originRequests } = scan;
  const isHomepage = pageUrl === originContext.origin;
  // `checkReadiness` runs both phases on this client, so its counter already
  // holds the origin's 429s. Count only what this page scan adds.
  const rateLimitedBefore = http.rateLimited;
  const response = isHomepage
    ? originContext.home
    : await http.get(pageUrl, { maxBytes: resolved.maxResponseBytes });
  const context = buildPageContext(http, originContext, { url: pageUrl, response }, resolved);
  // The origin checks alone pass the two-thirds rule, so without this a blocked
  // page gets a score. Before the checks: some of them send requests.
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
 * A scan in which no check ran at all is not a scan result either.
 *
 * `summariseBucket` excludes `na` checks from its denominator, which is right
 * until EVERY check is `na`: then nothing is available, nothing is earned, and
 * the report says `score: 0, tier: 'not-ready'` — a confident verdict about a
 * site that was never measured. That is exactly the failure the `na` status
 * exists to prevent, so say what actually happened instead.
 *
 * A backstop, not a normal path: a homepage that never answered is rejected
 * earlier by `assertReadable`, and one that did leaves the checks that read
 * only it measurable however small the budget. This catches the case where
 * some future change breaks that.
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
 * The share of the weight that has to be measured before a score means anything.
 *
 * Not a round number for its own sake: below this, the surviving checks are a
 * small and arbitrary sample being rescaled to a full 100, and the arithmetic
 * reliably produces a HIGHER score than a complete scan of the same site. A
 * site that answered one request of forty-three reported `91.8, agent-ready`.
 * Two thirds leaves room for the ordinary partial scan — a spent request
 * budget costs a handful of checks and still scores honestly — while refusing
 * to put a number on a scan that mostly did not happen.
 */
const MIN_MEASURED_WEIGHT = 2 / 3;

/**
 * A scan too partial to score is not a scan result.
 *
 * `assertSomethingMeasured` catches the all-or-nothing case. This catches the
 * one that actually happened: enough checks ran to produce a number, and the
 * number was better than the truth because everything that failed to run was
 * quietly dropped from the denominator.
 */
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

  // The class and the advice have to match what actually went wrong.
  // Throwing `BudgetExceededError` with "raise maxRequests" for an origin that
  // stopped answering sends a caller to enlarge a budget that was never spent,
  // and a caller that retries on that error loops forever.
  // `assertResponseReachable` separates the same three causes carefully.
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

/**
 * A page that cannot be fetched at all, or that answers with a block, is not a
 * scan result. Auditing a page we never read would only produce noise that
 * reads like findings.
 *
 * A destination the URL policy refused keeps its own error code, so a caller
 * can tell "your scanner would not go there" apart from "that site is down".
 */
function assertReadable(
  response: HttpResponse,
  verdict: PageAccess,
  details: { readonly origin: string; readonly page?: string },
): void {
  if (verdict.access !== 'ok') rejectUnreadable(response, verdict, details);
}

/** Throw the error for a response that is no page: no answer, or a block. */
function rejectUnreadable(
  response: HttpResponse,
  verdict: PageAccess,
  details: { readonly origin: string; readonly page?: string },
): never {
  const target = details.page ?? details.origin;
  if (verdict.access === 'unreachable') assertResponseReachable(response, target);
  throw blockedError(target, verdict, details);
}

/** The error for a page that answered the scanner with a block: there is no score to give. */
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
    // Not the site's fault and not a network problem: the scan's own byte or
    // request budget could not cover the homepage. Saying "check the domain"
    // sends the caller to look in the wrong place. A backstop: the homepage is
    // the first request, and `affordableResponseCap` keeps its cap inside what
    // the budget can grant, so this should not be reachable.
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

/**
 * The policy also refuses a name that gave no address. That is a domain to
 * check, not a target that the policy does not allow.
 */
function refusalError(failure: RequestFailure, target: string): HoneyguideError {
  if (NO_ADDRESS_REASONS.has(failure.reason ?? '')) {
    return new TargetUnreachableError(unreachableMessage('dns', target, failure.message), {
      details: { origin: target, kind: 'dns', access: 'unreachable' },
    });
  }
  // A refusal is not a broken site, so it must not read like one.
  return new UrlRefusedError(
    failure.reason ?? 'refused',
    `will not scan ${target}: ${failure.message}`,
    { details: { origin: target } },
  );
}

/** The advice has to match the cause: "check the domain" is right only when no answer came at all. */
function unreachableMessage(kind: string, target: string, reason: string): string {
  // The site answered.
  if (kind === 'rate-limited') return `could not scan ${target}: ${reason}. Scan again later.`;
  // The name resolved and the request went out. A site that drops automated
  // requests looks exactly like this.
  if (kind === 'timeout') {
    return `could not scan ${target}: the site does not answer automated requests (${reason})`;
  }
  return `could not reach ${target} (${reason}): check the domain and try again`;
}

/**
 * A consent or login page on another site is not the site. A score of that
 * page, or of the files of its host, says nothing about the site. The site
 * answered, so this is a block and not a failure to reach the site.
 */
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
    results.push(await runOneCheck(context, definition));
  }
  return results;
}

/**
 * Run a check, folding every failure mode into a reported outcome.
 *
 * A check that cannot run is `na` AND `unmeasured`, never `fail`. A spent
 * deadline is a fact about the scan, not a finding about the site, and
 * reporting it as a failure was how an outage turned into a bad score.
 *
 * A spent budget does NOT mean nothing can be measured. The homepage is already
 * fetched and parsed, and the checks that read only it — lang, title, headings,
 * metadata, rendered text — cost nothing more. Skipping those too made every
 * check `na`, and a report in which nothing is measurable scores 0 and reads
 * "not agent-ready": the exact verdict `na` exists to avoid. So the check runs,
 * and is marked unmeasured only if it actually asked for a request that the
 * budget turned away. Refusals return a failed response rather than throwing,
 * which is why this counts them instead of catching them.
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
    // One warning for a spent budget is enough: `noteExhaustedBudget` adds it.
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
    audiences: audiencesFor(definition.id),
    standards: guidance?.standards ?? [],
    wcag: guidance?.wcag ?? null,
    status: result.status,
    evidence: result.evidence,
    ...(unmeasured ? { unmeasured: true } : {}),
    ...advice(definition, result, guidance),
  };
}

/**
 * The parts of a check that tell the user what to fix. A check that did not
 * apply or was not measured (both `na`) has nothing to fix.
 */
function advice(
  definition: CheckDefinition,
  result: CheckResult,
  guidance: GuidanceEntry | undefined,
): Partial<Pick<ReadinessCheck, 'problem' | 'remediation' | 'guidance'>> {
  const { status } = result;
  if (status !== 'fail' && status !== 'partial') return {};
  const heading = result.problem ?? problemFor(status, guidance);
  return {
    ...(heading === undefined ? {} : { problem: heading }),
    remediation: definition.remediation,
    ...(guidance === undefined ? {} : { guidance: fixSteps(guidance) }),
  };
}

/**
 * A partial is a different finding from a failure, and saying so matters: a
 * site with no robots.txt evidences "default-allow, but policy is undeclared"
 * and must not be headlined "robots.txt tells AI crawlers to stay out".
 */
function problemFor(status: CheckStatus, guidance: GuidanceEntry | undefined): string | undefined {
  if (guidance === undefined) return undefined;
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

/** The caller's browser hook, bounded by what is left of the deadline. */
async function runPageProbe(context: ScanContext): Promise<void> {
  const hook = context.options.probePage;
  if (hook === null) return;
  try {
    // A caller's browser is outside every per-request timeout, so it is bound
    // here by what is left of the scan deadline: without this a hung hook
    // outlived both the deadline and the caller's abort signal.
    const limitMs = context.options.timeoutMs;
    using request = context.budget.signalForRequest(limitMs);
    const probed = await context.budget.race(
      hook(context.origin, { signal: request.signal }),
      'probePage hook',
      limitMs,
    );
    context.pageProbe = asPageProbe(probed, context.warnings);
  } catch (error) {
    // A caller's browser failing is not a scan failure: fall back to the
    // fetch-only view, which then says it cannot see runtime registrations.
    context.warnings.push(`the supplied probePage hook failed: ${errorMessage(error)}`);
    context.pageProbe = null;
  }
}

/**
 * What a caller's browser hook returned, checked before it is trusted.
 *
 * The value was stored unexamined under a field typed `PageProbeResult | null`.
 * Anything truthy then silenced the WebMCP blind-spot sentence — "tools
 * registered by JavaScript at runtime are not visible to a fetch-based scan" —
 * which is the one thing that stops a partial answer reading as a complete
 * one. A wrong `tools` type threw inside the detector instead, and the whole
 * WebMCP signal was dropped, including tools genuinely found in the markup.
 *
 * A malformed result is treated as no result, and said out loud.
 */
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

// ---------------------------------------------------------------------------
// Scoring
// ---------------------------------------------------------------------------

/**
 * A scan that ran out of budget produced a partial picture, and the report has
 * to say so even when every check happened to run before the budget went.
 */
function noteExhaustedBudget(context: ScanContext): void {
  const reason = context.budget.exhaustionReason;
  if (reason === null) return;
  context.warnings.push(
    `the scan stopped early because ${reason}: some evidence may be incomplete`,
  );
}

/**
 * A scan that declined to send requests has to say so, even when the budget is
 * intact: an origin the circuit breaker abandoned, or a destination the URL
 * policy refused, leaves checks unmeasured for reasons `noteExhaustedBudget`
 * never mentions.
 */
function noteRefusedRequests(context: ScanContext): void {
  if (context.budget.refusals === 0) return;
  if (context.budget.exhaustionReason !== null) return;
  context.warnings.push(
    `${context.budget.refusals} request(s) were not sent (an unreachable origin, ` +
      'or a destination the URL policy refused): the checks that needed them are unmeasured',
  );
}

/**
 * A site that answered HTTP 429 left checks unmeasured, and the report has to
 * say why. Without this the reader sees `na` and no cause.
 */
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

/**
 * A check that did not apply. NOT the same as one that was not measured.
 *
 * Both are reported `na`, and rescaling the bucket over "everything that is
 * not `na`" treated them identically — so a scan that answered one request and
 * then died rescaled four surviving checks to a perfect 25/25 extended bucket
 * and reported `score: 91.8, tier: agent-ready`, where the same homepage fully
 * measured scored 69.8. Coverage falling made the score go UP.
 *
 * Inapplicable checks are excluded, which is the documented intent: a site
 * with no API is not worse for having no OpenAPI document. Unmeasured checks
 * are counted separately and guarded by `assertEnoughMeasured`.
 */
function isInapplicable(check: ReadinessCheck): boolean {
  return check.status === 'na' && check.unmeasured !== true;
}

/**
 * Score one bucket. An unmeasured check counts as zero, and stays in the
 * denominator.
 *
 * Excluding it instead — which is what "everything that is not `na`" did —
 * rescaled the surviving checks to the full point total, so dropping a check
 * the honest scan FAILS raised the score. That is not an edge case at the
 * bottom of the budget range: one unmeasured core check out of fifteen took a
 * site from 83.2 "Operable with friction" to 85.9 "Agent-ready", on 92% of the
 * weight measured. Bounding it with a floor left the whole range above the
 * floor still wrong.
 *
 * Keeping it at zero makes the score a LOWER BOUND: a partial scan can never
 * read higher than the same site fully measured, and `coverage.unmeasured`
 * plus the bucket's own `unmeasured` say how much room is unaccounted for.
 * `assertEnoughMeasured` stops that bound from being uselessly loose.
 */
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
    // Attached to both buckets now: an inapplicable CORE check (which
    // `--no-ua-probes` produces) vanished from `total` with no field in the
    // report accounting for it.
    notApplicable: inBucket.filter((check) => isInapplicable(check)).length,
  };
}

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

/**
 * The readable floor.
 *
 * Tiers describe agent BEHAVIOUR, and an agent can use a site it can reach and
 * read, however bare its metadata and protocol surfaces. So a site that passes
 * reachability and serves real server-rendered text never rates below
 * `operable`, whatever its score. Plain-HTML sites are the canonical case: few
 * modern surfaces, perfectly usable by every agent.
 */
function applyTier(
  score: number,
  checks: readonly ReadinessCheck[],
): { tier: Tier; label: string; tierNote: string | null } {
  const band = tierForScore(score);
  if (band.id !== 'struggling' && band.id !== 'not-ready') {
    return { tier: band.id, label: band.label, tierNote: null };
  }

  const statusOf = (id: string): CheckStatus | undefined =>
    checks.find((check) => check.id === id)?.status;
  const renderStatus = statusOf('server-rendered-content');
  // Every clause must be MEASURED and passing. `agent-ua-reachability` is `na`
  // when `--no-ua-probes` turned it off, and accepting that let the flag
  // promote the tier of a site whose WAF blocks every AI crawler, while
  // attaching a note asserting "agents can use it today" about the one thing
  // the scan declined to look at.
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

/**
 * Per-audience sub-scores, on the same terms as the buckets.
 *
 * An unmeasured check counts as zero and stays in the denominator, for the
 * reason given on `summariseBucket`: excluding it let a profile read 76 where
 * the fully-measured scan said 68, and `ProfileScore` has no field that could
 * have disclosed it.
 */
function computeProfiles(
  checks: readonly ReadinessCheck[],
): Readonly<Record<AudienceKey, ProfileScore>> {
  const byId = new Map(checks.map((check) => [check.id, check]));
  const entries = (Object.keys(PROFILES) as AudienceKey[]).map((audience) => {
    const counted = PROFILES[audience]
      .map((id) => byId.get(id))
      .filter((check): check is ReadinessCheck => check !== undefined && !isInapplicable(check));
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

/** The total weight, the earned credit and the unmeasured count of applicable checks. */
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
