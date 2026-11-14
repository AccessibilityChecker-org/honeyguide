import type { HtmlDocument, Heading } from '../html/document.js';
import type { ScanBudget } from '../net/budget.js';
import type { HttpClient, HttpResponse } from '../net/http-client.js';

/**
 * The outcome of a check. The score does not count a `na` check, unless the
 * check is also unmeasured.
 */
export type CheckStatus = 'pass' | 'partial' | 'fail' | 'na';

export type CheckCategory =
  | 'discovery'
  | 'content'
  | 'security'
  | 'machine-content'
  | 'protocols'
  | 'commerce';

/** `core` checks test what every site needs. `extended` checks test surfaces for agents. */
export type CheckBucket = 'core' | 'extended';

export type Tier = 'agent-ready' | 'operable' | 'struggling' | 'not-ready';

export type Impact = 'high' | 'medium' | 'low';

export type AudienceKey =
  | 'ai_search_visibility'
  | 'browser_agent_usability'
  | 'api_tool_readiness'
  | 'agentic_commerce';

/** The return value of a check. `runOneCheck` reports any other value as an unmeasured check. */
export interface CheckResult {
  readonly status: CheckStatus;
  readonly evidence: string;
  /**
   * The heading for this result, in place of the guidance `problem` of the check.
   * Set it when the cause is not the one that the guidance describes.
   */
  readonly problem?: string;
  /**
   * The check found something that it cannot grade. The report marks the
   * check unmeasured, which a plain `na` does not.
   */
  readonly unmeasured?: true;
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
  /** The axe-core rule ids for this criterion. */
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
  /** One sentence that states the problem. The report uses it as the heading of a `fail`. */
  readonly problem: string;
  /** The heading of a `partial`. When it is not set, the report uses `problem`. */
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
  /** The report derives this value from `weight` and `bucket`. */
  readonly impact: Impact;
  readonly audiences: readonly AudienceKey[];
  readonly standards: readonly string[];
  readonly wcag: WcagLink | null;
  readonly status: CheckStatus;
  readonly evidence: string;
  /**
   * True when the scan could not measure the check, for example after the
   * deadline, a refused request or an internal error. The status is then `na`,
   * and the score counts the check as zero.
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
   * The number of checks in this bucket that do not apply to the site. The
   * score does not count them.
   */
  readonly notApplicable?: number;
  /**
   * The number of checks in this bucket that the scan could not measure. The
   * score counts each one as zero, and `total` does not include them.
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
  /**
   * The number of checks in this profile that the scan could not measure. Each
   * one counts as zero in `score`.
   */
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
 * Records when a check reads a response for a request that the scan did not
 * send. `runOneCheck` marks such a check as unmeasured, because the failed
 * response says nothing about the site.
 */
export interface ResourceAccess {
  /** Clears the recorded read. `runOneCheck` calls it before each check. */
  reset(): void;
  /** Records one such read, with the failure message of the response. */
  note(reason?: string): void;
  /** Returns true when a check read such a response after the last `reset`. */
  touched(): boolean;
  /** The failure message of the first unfetched response read since the last `reset`. */
  reason(): string | null;
}

/**
 * Could the scanner read the page?
 *
 * `challenged`: the response was a bot challenge. `forbidden`: HTTP 401 or
 * 403. `unreachable`: no response. A report has `ok`; an error carries the
 * other values.
 */
export type SiteAccess = 'ok' | 'challenged' | 'forbidden' | 'unreachable';

/** What the response for the page under test says about access. */
export interface PageAccess {
  readonly access: SiteAccess;
  readonly status: number;
  /** The bot-protection vendor, when the response names it. */
  readonly vendor: string | null;
}

export interface ScanCoverage {
  readonly checks: number;
  readonly pagesSampled: number;
  /** The number of checks that the scan could not measure. */
  readonly unmeasured: number;
  readonly requestsMade: number;
  readonly bytesRead: number;
  readonly elapsedMs: number;
}

export interface ReadinessReport {
  /** The version of the report format. */
  readonly version: 1;
  /**
   * The version of the scoring: `SCORING_VERSION` of the package that made the
   * report. Two scores compare only when their scoring versions are equal.
   */
  readonly scoringVersion: number;
  readonly site: string;
  /**
   * The URL that answered, after redirects. A site can redirect by the location
   * of the scanner, so two scans of one `site` can have different values here.
   */
  readonly finalUrl: string;
  /** The URL of the scanned page. It is set only when that page is not the homepage. */
  readonly page?: string;
  readonly checkedAt: string;
  /** Always `ok`: a page that the scanner could not read gives an error, not a report. */
  readonly access: SiteAccess;
  readonly score: number;
  readonly tier: Tier;
  readonly label: string;
  /** Set when the readable floor raises the tier above the tier of the score. */
  readonly tierNote?: string;
  /** Problems that did not stop the scan, for example a spent budget or a refused destination. */
  readonly warnings: readonly string[];
  readonly coverage: ScanCoverage;
  readonly buckets: ReportBuckets;
  readonly checks: readonly ReadinessCheck[];
  readonly profiles: Readonly<Record<AudienceKey, ProfileScore>>;
  readonly mcp?: McpReport;
}

/**
 * The step that a scan starts. `homepage`: the request for the homepage.
 * `site`: the requests for the other files of the site. `probe`: the MCP
 * session of the `probe` option. `check`: one check.
 */
export type ScanProgress =
  | { readonly phase: 'homepage' | 'site' | 'probe' }
  | {
      readonly phase: 'check';
      readonly id: string;
      readonly name: string;
      /** The place of the check in the report. The first check has 1. */
      readonly index: number;
      readonly total: number;
    };

/** What `verifyCheck` returns: the result of one check, and what the scan cost. */
export interface CheckVerification {
  readonly site: string;
  /** The URL that answered for the homepage, after redirects. */
  readonly finalUrl: string;
  readonly check: ReadinessCheck;
  /** The requests of the scan, redirect hops and retries included. */
  readonly requestsMade: number;
}

/** The tools that the `probePage` hook of the caller found after the page scripts ran. */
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

/** The paths that the origin scan fetches once and gives to every check. */
export const RESOURCE_PATHS = {
  llms: '/llms.txt',
  llmsFull: '/llms-full.txt',
  agentsMd: '/AGENTS.md',
  openapi: '/openapi.json',
  openapiWellKnown: '/.well-known/openapi.json',
  openapiYaml: '/openapi.yaml',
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
  /** The operation ids that occur more than once. OpenAPI requires each id to be unique. */
  readonly duplicateOperationIds: readonly string[];
  readonly describedPercent: number;
  readonly typedErrorPercent: number;
  readonly scopes: readonly string[];
  /** The first error from the validator, or null when the document is valid. */
  readonly validationProblem: string | null;
  /** The `openapi` version when the validator has no schema for it, else null. */
  readonly unvalidatedVersion: string | null;
}

/**
 * The requests that checks make at check time for facts about the origin. All
 * page scans of one origin share them, and each field holds a promise, so two
 * checks that ask at the same time send one request.
 */
export interface OriginProbes {
  readonly links: Map<string, Promise<HttpResponse>>;
  apiError: Promise<HttpResponse> | null;
  jsonRpc: Promise<HttpResponse> | null;
}

/** The trust pages that the `trust-pages` check looks for. */
export type TrustPageKind = 'about' | 'contact' | 'privacy';

/** The data that a check reads. `buildPageContext` makes one for each scanned page. */
export interface ScanContext {
  readonly origin: string;
  /** The origin of the homepage after redirects, for example the `www` host of an apex domain. */
  readonly finalOrigin: string;
  readonly http: HttpClient;
  readonly budget: ScanBudget;
  readonly options: ResolvedReadinessOptions;

  /** The response for the scanned page, which is the origin homepage only on a homepage scan. */
  readonly page: HttpResponse;
  /** The response for the origin homepage, on every scan. */
  readonly originHome: HttpResponse;
  readonly robots: HttpResponse;
  readonly notFound: HttpResponse;
  /**
   * The answer of the typed host to the missing path, when a trust page came
   * from that host after a redirect to another site. Otherwise `notFound`.
   */
  readonly typedNotFound: HttpResponse;
  readonly markdown: HttpResponse;
  readonly sitemap: SitemapReport;
  readonly about: HttpResponse;
  readonly contact: HttpResponse;
  readonly privacy: HttpResponse;
  /**
   * True for each trust page that is a real page of the site. The origin scan
   * compares each page with the origin homepage and the soft-404 page.
   */
  readonly trustPagesVerified: Readonly<Record<TrustPageKind, boolean>>;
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

/** The scan options after validation, with the defaults filled in. */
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
  /**
   * True for the first step of `verifyCheck`: the scan sends the request for
   * the homepage and turns each other request away.
   */
  readonly homepageOnly: boolean;
  /** The `onProgress` callback of the caller, or a function that does nothing. It never throws. */
  readonly onProgress: (progress: ScanProgress) => void;
  readonly probePage:
    | ((
        url: string,
        context: { readonly signal: AbortSignal },
      ) => Promise<PageProbeResult | undefined>)
    | null;
}
