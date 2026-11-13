/**
 * The readiness audit's public and internal shapes, in one place so the checks,
 * the report builder, the CLI and the type declarations cannot drift apart.
 */

import type { HtmlDocument, Heading } from '../html/document.js';
import type { ScanBudget } from '../net/budget.js';
import type { HttpClient, HttpResponse } from '../net/http-client.js';

/** A check's outcome. `na` is excluded from scoring entirely. */
export type CheckStatus = 'pass' | 'partial' | 'fail' | 'na';

export type CheckCategory =
  | 'discovery'
  | 'content'
  | 'security'
  | 'machine-content'
  | 'protocols'
  | 'commerce';

/** `core` is what every site needs; `extended` is agent-specific surfaces. */
export type CheckBucket = 'core' | 'extended';

export type Tier = 'agent-ready' | 'operable' | 'struggling' | 'not-ready';

export type Impact = 'high' | 'medium' | 'low';

export type AudienceKey =
  | 'ai_search_visibility'
  | 'browser_agent_usability'
  | 'api_tool_readiness'
  | 'agentic_commerce';

/** What a check returns. Anything else from a check body is a programming error. */
export interface CheckResult {
  readonly status: CheckStatus;
  readonly evidence: string;
  /**
   * The heading for this specific outcome.
   *
   * Guidance is written per check, so it describes the usual reason for a
   * status. When a check fails for a different reason, the generic sentence
   * becomes a false diagnosis pointing at an irrelevant repair, and the check
   * says what actually happened instead.
   */
  readonly problem?: string;
}

export interface CheckDefinition {
  readonly id: string;
  readonly name: string;
  readonly category: CheckCategory;
  readonly bucket: CheckBucket;
  readonly weight: number;
  readonly remediation: string;
  run(context: ScanContext): CheckResult | Promise<CheckResult>;
}

export interface CodeSample {
  readonly label: string;
  readonly lang: string;
  readonly code: string;
}

export interface WcagLink {
  readonly criterion: string;
  readonly name: string;
  readonly level: 'A' | 'AA' | 'AAA';
  /** Rule ids in the common WCAG rule vocabulary, for joining against findings. */
  readonly axeRules: readonly string[];
  readonly why: string;
}

export interface CheckGuidance {
  readonly meaning: string;
  readonly steps: readonly string[];
  readonly good?: CodeSample;
  readonly bad?: CodeSample;
  readonly docs?: { readonly label: string; readonly url: string };
}

export interface GuidanceEntry {
  /** One sentence naming what is wrong, for a work-list heading on a `fail`. */
  readonly problem: string;
  /**
   * The heading for a `partial`, when a partial means something materially
   * different from the failure. Without one the `problem` sentence is reused.
   */
  readonly partialProblem?: string;
  readonly standards: readonly string[];
  readonly meaning: string;
  readonly steps: readonly string[];
  readonly good?: CodeSample;
  readonly bad?: CodeSample;
  readonly docs?: { readonly label: string; readonly url: string };
  readonly wcag?: WcagLink;
}

export interface ReadinessCheck {
  readonly id: string;
  readonly name: string;
  readonly category: CheckCategory;
  readonly bucket: CheckBucket;
  readonly weight: number;
  /** Restated from weight and bucket, so severity can never contradict the score. */
  readonly impact: Impact;
  readonly audiences: readonly AudienceKey[];
  readonly standards: readonly string[];
  readonly wcag: WcagLink | null;
  readonly status: CheckStatus;
  readonly evidence: string;
  /**
   * True when the check could not be run at all (deadline, cancellation, or an
   * internal error). Distinct from `na`, which means the check does not apply.
   * An unmeasured check never counts for or against the score.
   */
  readonly unmeasured?: boolean;
  readonly problem?: string;
  readonly remediation?: string;
  readonly guidance?: CheckGuidance;
}

export interface EmergingSignal {
  readonly id: string;
  readonly evidence: string;
}

export interface BucketSummary {
  readonly earned: number;
  readonly available: number;
  readonly passing: number;
  readonly total: number;
  /**
   * Checks in this bucket that do not APPLY to this site, so they were
   * excluded from the score rather than counted against it.
   */
  readonly notApplicable?: number;
  /**
   * Checks in this bucket the scan could not measure. Reported separately from
   * `notApplicable` because the two were conflated: both are `na`, and
   * excluding both from the denominator let a scan that measured almost
   * nothing report a higher score than a complete one.
   */
  readonly unmeasured?: number;
}

export interface ReportBuckets {
  readonly core: BucketSummary;
  readonly extended: BucketSummary;
  readonly emerging: {
    readonly points: number;
    readonly max: number;
    readonly signals: readonly EmergingSignal[];
  };
}

export interface ProfileScore {
  /** Checks in this profile the scan could not measure. They counted as zero. */
  readonly unmeasured?: number;
  readonly score: number | null;
  readonly applicable: number;
}

export interface McpQualityCheck {
  readonly id: string;
  readonly name: string;
  readonly status: CheckStatus;
  readonly evidence: string;
  readonly remediation?: string;
}

export interface McpReport {
  readonly probed: boolean;
  readonly endpoint: string | null;
  readonly reachable?: boolean;
  readonly authRequired?: boolean;
  readonly serverInfo?: { readonly name?: string; readonly version?: string };
  readonly evidence?: string;
  readonly checks: readonly McpQualityCheck[];
  readonly passing: number;
  readonly total: number;
}

/**
 * A read of a response the budget refused, noticed as it happens.
 *
 * A refusal returns a failed response rather than throwing, so a check reading
 * one cannot tell "this site publishes no llms.txt" from "we never asked". The
 * checks must not be rewritten to know about budgets, so the context records
 * the read instead: `runOneCheck` marks a check that touched an unfetched
 * response `na`, and every other check keeps the measurement it already paid
 * for. Without it, one spent budget turned all 37 checks into `na` and the
 * report scored a healthy site 0 and called it "not agent-ready".
 */
export interface ResourceAccess {
  /** Forget any read recorded so far. Called before each check runs. */
  reset(): void;
  /** Record that an unfetched response was read, with the failure message that left it so. */
  note(reason?: string): void;
  /** Has an unfetched response been read since the last `reset`? */
  touched(): boolean;
  /** The failure message of the first unfetched response read since the last `reset`. */
  reason(): string | null;
}

/**
 * Could the scanner read the page?
 *
 * `challenged`: the response was a bot challenge. `forbidden`: HTTP 401 or
 * 403. `unreachable`: no response. A report has `ok`, or the value for a page
 * whose origin answered; an error carries the other values.
 */
export type SiteAccess = 'ok' | 'challenged' | 'forbidden' | 'unreachable';

/** What the response for the page under test says about access. */
export interface PageAccess {
  readonly access: Exclude<SiteAccess, 'unreachable'>;
  readonly status: number;
  /** The bot-protection vendor, when the response names it. */
  readonly vendor: string | null;
}

export interface ScanCoverage {
  readonly checks: number;
  readonly pagesSampled: number;
  /** Checks that could not be run. Zero on a healthy scan. */
  readonly unmeasured: number;
  readonly requestsMade: number;
  readonly bytesRead: number;
  readonly elapsedMs: number;
}

export interface ReadinessReport {
  readonly version: 1;
  readonly site: string;
  /**
   * The URL that answered, after redirects. A site can redirect by the location
   * of the scanner, so two scans of one `site` can have different values here.
   */
  readonly finalUrl: string;
  /** The page audited, when it is not the site's homepage (`scanPage`). */
  readonly page?: string;
  readonly checkedAt: string;
  /** `ok` unless the page under test answered with a block; then its content checks are unmeasured. */
  readonly access: SiteAccess;
  /** The bot-protection vendor behind a block, when the response names it. */
  readonly blockedBy?: string;
  readonly score: number;
  readonly tier: Tier;
  readonly label: string;
  /** Present when the readable floor lifted the tier above the score's tier. */
  readonly tierNote?: string;
  /** Non-fatal problems during the scan: a spent budget, a refused destination. */
  readonly warnings: readonly string[];
  readonly coverage: ScanCoverage;
  readonly buckets: ReportBuckets;
  readonly checks: readonly ReadinessCheck[];
  readonly profiles: Readonly<Record<AudienceKey, ProfileScore>>;
  readonly mcp?: McpReport;
}

/** Tools a caller's browser reported after the page's JavaScript ran. */
export interface PageProbeResult {
  readonly tools?: readonly { readonly name?: string; readonly description?: string }[];
}

export interface UaProbe {
  readonly name: string;
  readonly response: HttpResponse;
}

/** One listed page that was requested, and its answer. */
export interface SitemapSample {
  readonly url: string;
  readonly ok: boolean;
  /** The answer in words, such as `HTTP 404` or `no response: timed out`. */
  readonly status: string;
}

/** What the scan learned about the sitemap. */
export interface SitemapReport {
  /** The `Sitemap:` URLs robots.txt declares, in order. */
  readonly declared: readonly string[];
  /** The sitemap that was read, or null when none could be read. */
  readonly source: string | null;
  /** True when `source` is one robots.txt declares. */
  readonly sourceDeclared: boolean;
  readonly isIndex: boolean;
  /** Page URLs found, from the sitemap or from the children of an index. */
  readonly urls: readonly string[];
  readonly samples: readonly SitemapSample[];
  /** Why each sitemap URL that was tried could not be read. */
  readonly problems: readonly string[];
  /** True when a URL that was tried is a gzip file, which the scanner does not decompress. */
  readonly compressed: boolean;
  /** True when the budget or the URL policy stopped a request this report needed. */
  readonly incomplete: boolean;
}

export interface InteriorPage {
  readonly url: string;
  readonly response: HttpResponse;
  readonly document: HtmlDocument;
}

/** Well-known documents fetched once per scan. */
export const RESOURCE_PATHS = {
  llms: '/llms.txt',
  llmsFull: '/llms-full.txt',
  agentsMd: '/AGENTS.md',
  openapi: '/openapi.json',
  openapiWellKnown: '/.well-known/openapi.json',
  swagger: '/swagger.json',
  apiDocs: '/api-docs',
  mcpJson: '/.well-known/mcp.json',
  mcpCard: '/.well-known/mcp/server-card.json',
  a2aCard: '/.well-known/agent-card.json',
  agentsJson: '/.well-known/agents.json',
  apiCatalog: '/.well-known/api-catalog',
  ucp: '/.well-known/ucp',
  acp: '/.well-known/acp.json',
  botAuth: '/.well-known/http-message-signatures-directory',
  skills: '/.well-known/skills/index.json',
  webmcp: '/.well-known/webmcp.json',
  oauthAuthorizationServer: '/.well-known/oauth-authorization-server',
  openidConfiguration: '/.well-known/openid-configuration',
  oauthProtectedResource: '/.well-known/oauth-protected-resource',
  x402: '/.well-known/x402',
  pricing: '/pricing',
  cartPage: '/cart',
} as const;

export type ResourceKey = keyof typeof RESOURCE_PATHS;

export type ResourceMap = Readonly<Record<ResourceKey, HttpResponse>>;

export interface JsonLdSummary {
  readonly blocks: number;
  readonly types: ReadonlySet<string>;
  readonly invalid: number;
  readonly organization: Readonly<Record<string, unknown>> | null;
  readonly hasDateModified: boolean;
}

export interface OpenApiSummary {
  readonly operationCount: number;
  readonly operationIdPercent: number;
  /** Operation ids used more than once. The spec requires them to be unique. */
  readonly duplicateOperationIds: readonly string[];
  readonly describedPercent: number;
  readonly typedErrorPercent: number;
  readonly scopes: readonly string[];
  /** The validator's first objection, or null when the document is valid. */
  readonly validationProblem: string | null;
}

/**
 * Requests some checks make at check time that are facts about the ORIGIN:
 * whether llms.txt's links lead to readable pages, what an unknown API path
 * returns, whether `/api/mcp` answers JSON-RPC. Memoised on the origin so that
 * scanning fifty pages of one site probes once, not fifty times, and so that
 * two checks in one scan never race to make the same request. The promise is
 * stored, not the result, which is what makes the second property hold.
 */
export interface OriginProbes {
  readonly links: Map<string, Promise<HttpResponse>>;
  apiError: Promise<HttpResponse> | null;
  jsonRpc: Promise<HttpResponse> | null;
}

/** Everything a check may read. Assembled once per page by `buildPageContext`. */
export interface ScanContext {
  readonly origin: string;
  /** Where the homepage actually landed, which may differ (apex to www). */
  readonly finalOrigin: string;
  readonly http: HttpClient;
  readonly budget: ScanBudget;
  readonly options: ResolvedReadinessOptions;

  readonly home: HttpResponse;
  /** Whether `home` is the page, or a block in front of it. */
  readonly pageAccess: PageAccess;
  readonly robots: HttpResponse;
  readonly notFound: HttpResponse;
  readonly markdown: HttpResponse;
  readonly sitemap: SitemapReport;
  readonly about: HttpResponse;
  readonly contact: HttpResponse;
  readonly privacy: HttpResponse;
  readonly resources: ResourceMap;
  /** Responses from the API descriptions the homepage's `Link` header names, in header order. */
  readonly linkedApiDescriptions: readonly HttpResponse[];

  readonly uaProbes: readonly UaProbe[] | null;
  readonly interiorPages: readonly InteriorPage[];
  readonly access: ResourceAccess;
  readonly originProbes: OriginProbes;

  readonly document: HtmlDocument;
  readonly html: string;
  readonly text: string;
  readonly headings: readonly Heading[];
  readonly jsonLd: JsonLdSummary;
  readonly openapi: OpenApiSummary | null;

  mcpReport: McpReport | null;
  pageProbe: PageProbeResult | null;
  readonly warnings: string[];
}

/** Options after defaults are applied and every value is validated. */
export interface ResolvedReadinessOptions {
  readonly probe: boolean;
  readonly probeAllowCrossOrigin: boolean;
  readonly probeEndpointHosts: readonly string[];
  readonly probeCallUnknownTool: boolean;
  readonly uaProbes: boolean;
  readonly timeoutMs: number;
  readonly deadlineMs: number;
  readonly maxTotalBytes: number;
  readonly maxRequests: number;
  readonly maxConcurrent: number;
  readonly maxResponseBytes: number;
  readonly interiorPageLimit: number;
  readonly probePage:
    | ((
        url: string,
        context: { readonly signal: AbortSignal },
      ) => Promise<PageProbeResult | undefined>)
    | null;
}
