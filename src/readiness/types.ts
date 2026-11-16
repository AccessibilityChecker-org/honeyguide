import type { HtmlDocument, Heading } from '../html/document.js';
import type { ScanBudget } from '../net/budget.js';
import type { HttpClient, HttpResponse } from '../net/http-client.js';
import type { commerceChecks } from './checks/commerce.js';
import type { contentChecks } from './checks/content.js';
import type { discoveryChecks } from './checks/discovery.js';
import type { machineContentChecks } from './checks/machine-content.js';
import type { protocolChecks } from './checks/protocols.js';
import type { securityChecks } from './checks/security.js';

/** The outcome of a check. The score does not count a `na` check, unless it is also unmeasured. */
export type CheckStatus = 'pass' | 'partial' | 'fail' | 'na';

export type CheckCategory =
  | 'discovery'
  | 'content'
  | 'security'
  | 'machine-content'
  | 'protocols'
  | 'commerce';

/**
 * `core` checks test what every site needs. `extended` checks test surfaces for
 * agents. `emerging` checks test a standard that almost no site has: the report
 * has their result, and the score does not count it.
 */
export type CheckBucket = 'core' | 'extended' | 'emerging';

export type Tier = 'agent-ready' | 'operable' | 'struggling' | 'not-ready';

export type Impact = 'high' | 'medium' | 'low';

export type AudienceKey =
  | 'ai_search_visibility'
  | 'browser_agent_usability'
  | 'api_tool_readiness'
  | 'agentic_commerce';

/** The return value of a check. `runOneCheck` reports each other value as an unmeasured check. */
export interface CheckResult {
  readonly status: CheckStatus;
  readonly evidence: string;
  /** The heading for this result, when the cause is not the cause that the guidance describes. */
  readonly problem?: string;
  /** The check found something that it cannot grade. The report marks the check unmeasured. */
  readonly unmeasured?: true;
}

/** The id of a check, from the check definitions. */
export type CheckId = (
  | typeof discoveryChecks
  | typeof contentChecks
  | typeof securityChecks
  | typeof machineContentChecks
  | typeof protocolChecks
  | typeof commerceChecks
)[number]['id'];

export interface CheckDefinition<Id extends string = CheckId> {
  readonly id: Id;
  readonly name: string;
  readonly category: CheckCategory;
  readonly bucket: CheckBucket;
  readonly weight: number;
  /** The audiences whose sub-score counts this check. A check with none is foundational. */
  readonly audiences: readonly AudienceKey[];
  /** True when the check sends requests about the origin at check time. */
  readonly probesOrigin?: true;
  readonly remediation: string;
  run(context: ScanContext): CheckResult | Promise<CheckResult>;
}

/** Keeps the id of each definition as a literal type, so `CheckId` is a union of the ids. */
export function defineChecks<Id extends string>(
  checks: readonly CheckDefinition<Id>[],
): readonly CheckDefinition<Id>[] {
  return checks;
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
  readonly id: CheckId;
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
  /** True when the scan could not measure the check. The status is `na`, and the score is zero. */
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
  /** The number of checks in this bucket that do not apply. The score does not count them. */
  readonly notApplicable?: number;
  /** The number of checks that the scan could not measure. `total` does not include them. */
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
  /** The number of unmeasured checks in this profile. Each one counts as zero in `score`. */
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

/** Records when a check reads a response for a request that the scan did not send. */
export interface ResourceAccess {
  reset(): void;
  note(reason?: string): void;
  touched(): boolean;
  reason(): string | null;
}

/**
 * Could the scanner read the page? `challenged`: a bot challenge. `forbidden`: HTTP 401 or 403.
 * `unreachable`: no response. A report has `ok`, and an error carries the other values.
 */
export type SiteAccess = 'ok' | 'challenged' | 'forbidden' | 'unreachable';

export interface PageAccess {
  readonly access: SiteAccess;
  readonly status: number;
  /** The bot-protection vendor, when the response names it. */
  readonly vendor: string | null;
}

export interface ScanCoverage {
  readonly checks: number;
  readonly pagesSampled: number;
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
  /** The URL that answered, after redirects. A site can redirect by the location of the scanner. */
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

/** The tools that the `probePage` hook of the caller found. */
export interface PageProbeResult {
  readonly tools?: readonly { readonly name?: string; readonly description?: string }[];
}

export interface UaProbe {
  readonly name: string;
  readonly response: HttpResponse;
}

export interface SitemapSample {
  readonly url: string;
  readonly ok: boolean;
  /** The answer in words, such as `HTTP 404` or `no response: timed out`. */
  readonly status: string;
}

export interface SitemapReport {
  /** The `Sitemap:` URLs that robots.txt declares, in order. */
  readonly declared: readonly string[];
  readonly source: string | null;
  readonly sourceDeclared: boolean;
  readonly isIndex: boolean;
  /** The page URLs, from the sitemap or from the children of an index. */
  readonly urls: readonly string[];
  readonly samples: readonly SitemapSample[];
  /** The reason that the scan could not read each sitemap URL that it tried. */
  readonly problems: readonly string[];
  /** True when a tried URL is a gzip file, which the scanner does not decompress. */
  readonly compressed: boolean;
  /** True when the budget or the URL policy stopped a request that this report needed. */
  readonly incomplete: boolean;
}

export interface InteriorPage {
  readonly url: string;
  readonly response: HttpResponse;
  readonly document: HtmlDocument;
}

/** The paths that the origin scan fetches once for all checks. */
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
  /** The URL that answered with the document. */
  readonly url: string;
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
 * The check-time requests for facts about the origin, shared by all its page scans. Each field
 * holds a promise, so two checks send one request.
 */
export interface OriginProbes {
  readonly links: Map<string, Promise<HttpResponse>>;
  apiError: Promise<HttpResponse> | null;
  jsonRpc: Promise<HttpResponse> | null;
}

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
  /** The answer of the typed host to the missing path, when a trust page came from that host. */
  readonly typedNotFound: HttpResponse;
  readonly markdown: HttpResponse;
  readonly sitemap: SitemapReport;
  readonly about: HttpResponse;
  readonly contact: HttpResponse;
  readonly privacy: HttpResponse;
  /** True for each trust page that is a real page of the site. */
  readonly trustPagesVerified: Readonly<Record<TrustPageKind, boolean>>;
  readonly resources: ResourceMap;
  /** The responses of the API descriptions that the `Link` header of the homepage names. */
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
