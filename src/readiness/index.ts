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
  InvalidArgumentError,
  TargetUnreachableError,
  UrlBlockedError,
  errorMessage,
} from '../errors.js';
import { ScanBudget } from '../net/budget.js';
import { HttpClient } from '../net/http-client.js';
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
import { DEFAULT_USER_AGENT, buildContext } from './context.js';
import { commerceChecks } from './checks/commerce.js';
import { contentChecks } from './checks/content.js';
import { discoveryChecks } from './checks/discovery.js';
import { machineContentChecks } from './checks/machine-content.js';
import { protocolChecks } from './checks/protocols.js';
import { securityChecks } from './checks/security.js';
import { EMERGING_CAP, collectEmerging } from './emerging.js';
import { GUIDANCE } from './guidance.js';
import { probeMcpQuality } from './mcp-probe.js';
import { nowIso } from './support.js';
import type {
  AudienceKey,
  BucketSummary,
  CheckBucket,
  CheckGuidance,
  CheckDefinition,
  CheckResult,
  CheckStatus,
  EmergingSignal,
  GuidanceEntry,
  Impact,
  ProfileScore,
  ReadinessCheck,
  ReadinessReport,
  ReportBuckets,
  ResolvedReadinessOptions,
  ScanContext,
  Tier,
} from './types.js';

export type * from './types.js';
export { GUIDANCE } from './guidance.js';
export { EMERGING_CAP, EMERGING_SIGNALS } from './emerging.js';
export { PROBE_USER_AGENTS, DEFAULT_USER_AGENT } from './context.js';

/** The full check registry. To add a check, add it to the matching category file. */
export const CHECKS: readonly CheckDefinition[] = [
  ...discoveryChecks,
  ...contentChecks,
  ...securityChecks,
  ...machineContentChecks,
  ...protocolChecks,
  ...commerceChecks,
];

export const CORE_POINTS = 75;
export const EXTENDED_POINTS = 25;

export interface TierBand {
  /** Lowest score in this band. */
  readonly minimum: number;
  readonly id: Tier;
  readonly label: string;
}

/** Score to named tier, best first. Thresholds are Honeyguide's own calibration. */
export const TIERS: readonly TierBand[] = [
  { minimum: 85, id: 'agent-ready', label: 'Agent-ready' },
  { minimum: 65, id: 'operable', label: 'Operable with friction' },
  { minimum: 40, id: 'struggling', label: 'Agents will struggle' },
  { minimum: 0, id: 'not-ready', label: 'Not agent-ready' },
];

/** The band a score lands in. Always matches, because the last band starts at 0. */
export function tierForScore(score: number): TierBand {
  return TIERS.find((band) => score >= band.minimum) ?? NOT_READY;
}

const NOT_READY: TierBand = { minimum: 0, id: 'not-ready', label: 'Not agent-ready' };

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
  /** Cancel the scan. Checks that did not run are reported as unmeasured. */
  signal?: AbortSignal;
  /** Permit non-public addresses. Only for scanning a host you control. */
  allowPrivateAddresses?: boolean;
  /** Restrict every outbound request to these hosts. */
  allowedHosts?: readonly string[];
  /** Override DNS resolution used by the URL policy. */
  resolveDns?: (hostname: string) => Promise<readonly string[]>;
  /** Refuse to run without DNS-based address checks. Default true. */
  requireDns?: boolean;
  /** User-Agent for the scanner's own requests. */
  userAgent?: string;
  /**
   * Hook for a caller that already runs a browser. Honeyguide never launches
   * one. Supply this and runtime-registered WebMCP tools appear in the
   * evidence; omit it and the evidence says that blind spot out loud.
   */
  probePage?: (
    url: string,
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
  'userAgent',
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

interface ValidatedOptions {
  readonly resolved: ResolvedReadinessOptions;
  readonly fetchImpl: typeof fetch;
  readonly policy: UrlPolicy;
  readonly signal: AbortSignal | undefined;
  readonly userAgent: string;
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

  const signal = options['signal'];
  if (signal !== undefined && !(signal instanceof AbortSignal)) {
    throw new InvalidArgumentError('checkReadiness(options).signal must be an AbortSignal');
  }

  return {
    fetchImpl: resolveFetch(options),
    policy: buildPolicy(options),
    signal,
    userAgent: userAgent ?? DEFAULT_USER_AGENT,
    resolved: {
      probe: readBoolean(options, 'probe', false),
      probeAllowCrossOrigin: readBoolean(options, 'probeAllowCrossOrigin', false),
      probeEndpointHosts: probeEndpointHosts ?? [],
      probeCallUnknownTool: readBoolean(options, 'probeCallUnknownTool', false),
      uaProbes: readBoolean(options, 'uaProbes', true),
      timeoutMs: readNumber(options, 'timeoutMs', LIMITS.timeoutMs),
      deadlineMs: readNumber(options, 'deadlineMs', LIMITS.deadlineMs),
      maxTotalBytes: readNumber(options, 'maxTotalBytes', LIMITS.maxTotalBytes),
      maxRequests: readNumber(options, 'maxRequests', LIMITS.maxRequests),
      maxConcurrent: readNumber(options, 'maxConcurrent', LIMITS.maxConcurrent),
      maxResponseBytes: readNumber(options, 'maxResponseBytes', LIMITS.maxResponseBytes),
      interiorPageLimit: readNumber(options, 'interiorPageLimit', LIMITS.interiorPageLimit),
      probePage: (probePage ?? null) as ResolvedReadinessOptions['probePage'],
    },
  };
}

/** Normalise a bare domain or a URL into an origin. */
export function normalizeSite(site: unknown): string {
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
 * @throws {UrlBlockedError}        the target itself is not a permitted destination
 */
export async function checkReadiness(
  site: string,
  options?: ReadinessOptions,
): Promise<ReadinessReport> {
  const { resolved, fetchImpl, policy, signal, userAgent } = validateOptions(options);
  const origin = normalizeSite(site);

  const budget = new ScanBudget({
    deadlineMs: resolved.deadlineMs,
    maxTotalBytes: resolved.maxTotalBytes,
    maxRequests: resolved.maxRequests,
    ...(signal === undefined ? {} : { signal }),
  });
  const http = new HttpClient({
    fetchImpl,
    policy,
    budget,
    userAgent,
    requestTimeoutMs: resolved.timeoutMs,
    maxConcurrent: resolved.maxConcurrent,
    defaultMaxBytes: resolved.maxResponseBytes,
  });

  const context = await buildContext(http, origin, resolved);
  assertReachable(context);

  const checks = await runChecks(context);
  await runProbes(context);

  noteExhaustedBudget(context);

  const emerging = collectEmerging(context);
  const buckets = scoreBuckets(checks, emerging);
  const score = Math.min(
    100,
    roundToTenth(buckets.core.earned + buckets.extended.earned + buckets.emerging.points),
  );
  const { tier, label, tierNote } = applyTier(score, checks);

  return {
    version: 1,
    site: origin,
    checkedAt: nowIso(),
    score,
    tier,
    label,
    ...(tierNote === null ? {} : { tierNote }),
    warnings: context.warnings,
    coverage: {
      checks: CHECKS.length,
      pagesSampled: 1 + context.interiorPages.length,
      unmeasured: checks.filter((check) => check.unmeasured === true).length,
      requestsMade: budget.snapshot().requestsMade,
      bytesRead: budget.snapshot().bytesRead,
      elapsedMs: budget.elapsedMs,
    },
    buckets,
    checks,
    profiles: computeProfiles(checks),
    ...(context.mcpReport === null ? {} : { mcp: context.mcpReport }),
  };
}

/**
 * A homepage that cannot be fetched at all is not a scan result. Auditing a
 * site we never reached would only produce noise that reads like findings.
 *
 * A destination the URL policy refused keeps its own error code, so a caller
 * can tell "your scanner would not go there" apart from "that site is down".
 */
function assertReachable(context: ScanContext): void {
  if (context.home.status !== 0) return;
  const failure = context.home.failure;
  const reason = failure?.message ?? 'network error';

  if (failure?.kind === 'blocked') {
    // A refusal is not a broken site, so it must not read like one.
    throw new UrlBlockedError(
      failure.reason ?? 'refused',
      `will not scan ${context.origin}: ${reason}`,
      { details: { origin: context.origin } },
    );
  }
  const message = `could not reach ${context.origin} (${reason}): check the domain and try again`;
  throw new TargetUnreachableError(message, {
    details: { origin: context.origin, kind: failure?.kind ?? 'network' },
  });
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
  for (const definition of CHECKS) {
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
 */
async function runOneCheck(
  context: ScanContext,
  definition: CheckDefinition,
): Promise<ReadinessCheck> {
  const exhausted = context.budget.exhaustionReason;
  if (exhausted !== null) {
    return buildCheck(definition, { status: 'na', evidence: `not measured: ${exhausted}` }, true);
  }

  let result: CheckResult;
  try {
    const raw: unknown = await definition.run(context);
    if (!isCheckResult(raw)) {
      throw new TypeError(`check returned ${typeof raw} instead of a { status, evidence } result`);
    }
    result = raw;
  } catch (error) {
    const reason = context.budget.exhaustionReason ?? errorMessage(error);
    context.warnings.push(`${definition.id} could not be measured: ${reason}`);
    return buildCheck(definition, { status: 'na', evidence: `not measured: ${reason}` }, true);
  }
  return buildCheck(definition, result, false);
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
    ...advice(definition, result.status, guidance),
  };
}

/**
 * The parts of a check that only exist when there is work to do.
 *
 * `problem` asserts something about this site, so it is attached only on a
 * genuine problem, never on `na`. `guidance` is reference material and rides
 * along with `remediation` whenever the check is not passing.
 */
function advice(
  definition: CheckDefinition,
  status: CheckStatus,
  guidance: GuidanceEntry | undefined,
): Partial<Pick<ReadinessCheck, 'problem' | 'remediation' | 'guidance'>> {
  if (status === 'pass') return {};
  const openWork = status === 'fail' || status === 'partial';
  return {
    ...(openWork && guidance !== undefined ? { problem: problemFor(status, guidance) } : {}),
    remediation: definition.remediation,
    ...(guidance === undefined ? {} : { guidance: fixSteps(guidance) }),
  };
}

/**
 * A partial is a different finding from a failure, and saying so matters: a
 * site with no robots.txt evidences "default-allow, but policy is undeclared"
 * and must not be headlined "robots.txt tells AI crawlers to stay out".
 */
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

async function runProbes(context: ScanContext): Promise<void> {
  // The MCP suite is score-neutral except for the single mcp-quality emerging
  // signal, so a scan scores the same with and without --probe.
  if (context.options.probe) {
    try {
      context.mcpReport = await probeMcpQuality(context);
    } catch (error) {
      context.warnings.push(`the MCP probe did not complete: ${errorMessage(error)}`);
    }
  }

  const hook = context.options.probePage;
  if (hook === null) return;
  try {
    context.pageProbe = (await hook(context.origin)) ?? null;
  } catch (error) {
    // A caller's browser failing is not a scan failure: fall back to the
    // fetch-only view, which then says it cannot see runtime registrations.
    context.warnings.push(`the supplied probePage hook failed: ${errorMessage(error)}`);
    context.pageProbe = null;
  }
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

function creditFor(check: ReadinessCheck): number {
  if (check.status === 'pass') return check.weight;
  if (check.status === 'partial') return check.weight / 2;
  return 0;
}

function summariseBucket(
  checks: readonly ReadinessCheck[],
  bucket: CheckBucket,
  points: number,
): BucketSummary {
  const inBucket = checks.filter((check) => check.bucket === bucket);
  const applicable = inBucket.filter((check) => check.status !== 'na');
  const available = applicable.reduce((total, check) => total + check.weight, 0);
  const earned = applicable.reduce((total, check) => total + creditFor(check), 0);

  return {
    earned: available === 0 ? 0 : roundToTenth((earned / available) * points),
    available: points,
    passing: applicable.filter((check) => check.status === 'pass').length,
    total: applicable.length,
    ...(bucket === 'extended' ? { notApplicable: inBucket.length - applicable.length } : {}),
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
  const uaStatus = statusOf('agent-ua-reachability');
  const renderStatus = statusOf('server-rendered-content');
  const readable =
    statusOf('http-accessibility') === 'pass' &&
    (uaStatus === 'pass' || uaStatus === 'na') &&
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
    const applicable = PROFILES[audience]
      .map((id) => byId.get(id))
      .filter((check): check is ReadinessCheck => check !== undefined && check.status !== 'na');
    if (applicable.length === 0) return [audience, { score: null, applicable: 0 }] as const;

    const weight = applicable.reduce((total, check) => total + check.weight, 0);
    const earned = applicable.reduce((total, check) => total + creditFor(check), 0);
    return [
      audience,
      { score: Math.round((earned / weight) * 100), applicable: applicable.length },
    ] as const;
  });
  return Object.fromEntries(entries) as Readonly<Record<AudienceKey, ProfileScore>>;
}

function roundToTenth(value: number): number {
  return Math.round(value * 10) / 10;
}
