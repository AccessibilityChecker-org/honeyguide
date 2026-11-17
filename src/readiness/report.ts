/**
 * The types that a caller of `honeyguide/readiness` sees: the options, the report and its parts.
 * This module imports no internal type, so the published declarations stay closed.
 */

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

/**
 * The id of a check, in the order of the report. The check registry does not compile with an id
 * outside this union, and a test fails when an id here has no check.
 */
export type CheckId =
  | 'http-accessibility'
  | 'meta-robots-indexable'
  | 'agent-ua-reachability'
  | 'ai-crawler-access'
  | 'sitemap'
  | 'agent-friendly-404'
  | 'redirect-hygiene'
  | 'server-rendered-content'
  | 'document-metadata'
  | 'heading-hierarchy'
  | 'semantic-landmarks'
  | 'link-text-quality'
  | 'img-alt-coverage'
  | 'interior-pages-render'
  | 'https-transport'
  | 'security-headers'
  | 'llms-txt'
  | 'llms-quality'
  | 'agents-md'
  | 'markdown-negotiation'
  | 'json-ld'
  | 'high-value-schema'
  | 'org-schema-completeness'
  | 'trust-pages'
  | 'content-freshness'
  | 'context-budget'
  | 'openapi-spec'
  | 'openapi-quality'
  | 'oauth-discovery'
  | 'scoped-permissions'
  | 'json-error-responses'
  | 'mcp-discovery'
  | 'a2a-agent-card'
  | 'agents-json'
  | 'pricing-discoverable'
  | 'cart-reachable'
  | 'commerce-protocol';

/** The plain metadata of a check, as `CHECKS` publishes it. */
export interface CheckMeta {
  readonly id: CheckId;
  readonly name: string;
  readonly category: CheckCategory;
  readonly bucket: CheckBucket;
  readonly weight: number;
  /** The audiences whose sub-score counts this check. A check with none is foundational. */
  readonly audiences: readonly AudienceKey[];
  /** True when the check sends requests about the origin at check time. */
  readonly probesOrigin?: true;
  readonly remediation: string;
}

/** The plain metadata of an emerging signal, as `EMERGING_SIGNALS` publishes it. */
export interface EmergingMeta {
  readonly id: string;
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
  readonly access: 'ok';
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
  ) => Promise<PageProbeResult | undefined>;
}
