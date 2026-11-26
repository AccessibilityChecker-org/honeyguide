/**
 * The internal types of the scanner: the data that a check reads, and the shape of a check. The
 * package does not publish them. A caller sees the types of `report.ts` only.
 */

import type { HtmlDocument, Heading } from '../html/document.js';
import type { ScanBudget } from '../net/budget.js';
import type { HttpClient, HttpResponse } from '../net/http-client.js';
import type {
  CheckMeta,
  CheckId,
  CheckStatus,
  McpReport,
  PageProbeResult,
  ScanProgress,
} from './report.js';

/** The return value of a check. */
export interface CheckResult {
  readonly status: CheckStatus;
  readonly evidence: string;
  /** The heading for this result, when the cause is not the cause that the guidance describes. */
  readonly problem?: string;
  /** The check found something that it cannot grade. The report marks the check unmeasured. */
  readonly unmeasured?: true;
}

/** A check: its metadata and the function that grades a page. */
export interface CheckDefinition<Id extends string = CheckId> extends Omit<CheckMeta, 'id'> {
  readonly id: Id;
  /** True when the check sends requests about the origin at check time. */
  readonly probesOrigin?: true;
  run(context: ScanContext): CheckResult | Promise<CheckResult>;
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
