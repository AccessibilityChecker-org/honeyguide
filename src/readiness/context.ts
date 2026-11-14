/**
 * Builds the shared context a readiness scan runs against.
 *
 * Ordering matters: the homepage is fetched FIRST and on its own. A site that
 * does not answer at all is not a scan result, and firing forty requests at a
 * dead origin before working that out is both slow and rude. Everything else
 * then runs in parallel through the client's concurrency gate.
 *
 * Every fetch here is one line plus the check that reads it, and the full list
 * is documented in the README under "What the scanner sends to your site".
 * Adding a fetch means updating that list.
 */

import { errorMessage } from '../errors.js';
import type { HtmlDocument } from '../html/document.js';
import type { HttpClient, HttpResponse } from '../net/http-client.js';
import { carriesNoEvidence, originOf } from '../net/http-client.js';
import {
  RESOURCE_PATHS,
  type InteriorPage,
  type McpReport,
  type OriginProbes,
  type ResourceKey,
  type ResourceAccess,
  type OpenApiSummary,
  type PageAccess,
  type ResourceMap,
  type ResolvedReadinessOptions,
  type ScanContext,
  type SitemapReport,
  type TrustPageKind,
  type UaProbe,
} from './types.js';
import { apiDescriptionLinks } from './link-header.js';
import { classifyAccess, describeBlock } from './bot-protection.js';
import { fetchSitemap } from './sitemap.js';
import {
  OPENAPI_KEYS,
  TRUST_PAGE_MIN_CHARS,
  isCutOpenApi,
  isSameSite,
  normalisedText,
  okDocument,
  openApiResponses,
  parseOpenApi,
  parseRobots,
  summarizeJsonLd,
} from './support.js';
import { PROBE_USER_AGENTS } from './bots.js';

export const DEFAULT_USER_AGENT =
  'Honeyguide-Readiness/1.0 (+https://github.com/AccessibilityChecker-org/honeyguide)';

/**
 * Per-response byte caps by document kind.
 *
 * A well-known JSON document has no business being megabytes, so capping by
 * kind bounds a scan far more tightly than one global limit would. All caps
 * derive from `maxResponseBytes`, so lowering that option genuinely lowers
 * every cap rather than being quietly overridden here.
 */
type DocumentKind = 'html' | 'text' | 'json' | 'openapi';

const KIND_CEILINGS: Readonly<Record<DocumentKind, number>> = {
  html: Number.POSITIVE_INFINITY,
  text: 1024 * 1024,
  json: 512 * 1024,
  // The OpenAPI document of a public API can be megabytes.
  openapi: Number.POSITIVE_INFINITY,
};

function capsFor(options: ResolvedReadinessOptions): Readonly<Record<DocumentKind, number>> {
  const pageCap = options.maxResponseBytes;
  return {
    html: pageCap,
    text: Math.min(pageCap, KIND_CEILINGS.text),
    json: Math.min(pageCap, KIND_CEILINGS.json),
    openapi: pageCap,
  };
}

/** Which kind each well-known resource is. */
const RESOURCE_KINDS: Readonly<Record<ResourceKey, DocumentKind>> = {
  llms: 'text',
  llmsFull: 'text',
  agentsMd: 'text',
  openapi: 'openapi',
  openapiWellKnown: 'openapi',
  openapiYaml: 'openapi',
  swagger: 'openapi',
  apiDocs: 'openapi',
  mcpJson: 'json',
  mcpCard: 'json',
  a2aCard: 'json',
  agentsJson: 'json',
  apiCatalog: 'json',
  ucp: 'json',
  acp: 'json',
  botAuth: 'json',
  skills: 'json',
  webmcp: 'json',
  oauthAuthorizationServer: 'json',
  openidConfiguration: 'json',
  oauthProtectedResource: 'json',
  x402: 'json',
  pricing: 'html',
  cartPage: 'html',
};

const NON_CONTENT_EXTENSION =
  /\.(?:png|jpe?g|gif|svg|webp|avif|css|js|mjs|ico|woff2?|ttf|pdf|zip|gz|mp4|mp3|xml|json)(?:\?|#|$)/i;
const NON_HTTP_SCHEME = /^(?:mailto:|tel:|javascript:|sms:|data:)/i;

/**
 * Turning the user-agent probes off removes a measurement, not a problem.
 *
 * `agent-ua-reachability` carries weight 7 and drops out of the core
 * denominator when it is `na`, so the score with the flag is not comparable to
 * the score without it. Say so in the report rather than leaving the caller to
 * infer it from `coverage.unmeasured`.
 */
export function noteDisabledProbes(context: ScanContext): void {
  if (context.uaProbes !== null) return;
  context.warnings.push(
    'user-agent probes were disabled, so whether AI crawlers are blocked was not measured: ' +
      'the score is not comparable to a scan with them on',
  );
}

/** A fresh recorder. Behaviour rather than a flag, so a reader cannot narrow it away. */
function createResourceAccess(): ResourceAccess {
  let touchedUnfetched = false;
  let firstReason: string | null = null;
  return {
    reset(): void {
      touchedUnfetched = false;
      firstReason = null;
    },
    note(reason?: string): void {
      touchedUnfetched = true;
      firstReason ??= reason ?? null;
    },
    touched(): boolean {
      return touchedUnfetched;
    },
    reason(): string | null {
      return firstReason;
    },
  };
}

/**
 * Put a recording getter on the refused responses, and only on those.
 *
 * The getters go on the object a check will actually read. Copying a wrapped
 * object — spreading it into the context, say — fires every getter once at
 * build time and hands the checks plain values, which records nothing.
 */
function recordReadsOn<T extends Readonly<Record<keyof T, HttpResponse>>>(
  target: T,
  responses: T,
  access: ResourceAccess,
): void {
  for (const key of Object.keys(responses) as (keyof T)[]) {
    const response = responses[key];
    if (!carriesNoEvidence(response.failure)) continue;
    Object.defineProperty(target, key, {
      enumerable: true,
      configurable: true,
      get: (): HttpResponse => {
        access.note(response.failure?.message);
        return response;
      },
    });
  }
}

interface FanOutGroups {
  readonly sampled: readonly InteriorPage[];
  readonly readable: readonly InteriorPage[];
  readonly uaProbes: readonly UaProbe[] | null;
}

/**
 * Record reads of the two fan-out groups that are not plain response records.
 *
 * `recordReadsOn` handles `resources` and the fixed pages, which are objects
 * of responses. Interior pages are an array and the user-agent probes are an
 * array of `{ name, response }`, so each needs its own getter — and the probes
 * were the group nobody remembered. A refused probe has `ok: false`, which
 * `agent-ua-reachability` counts as "blocked", so a spent request budget
 * produced "all AI agent user-agents blocked" on the heaviest core check,
 * weight 7, with a remediation blaming the operator's WAF.
 */
function recordGroupReads(
  context: ScanContext,
  access: ResourceAccess,
  groups: FanOutGroups,
): void {
  const { sampled, readable, uaProbes } = groups;

  const starvedPage = sampled.find((page) => carriesNoEvidence(page.response.failure));
  if (starvedPage !== undefined) {
    Object.defineProperty(context, 'interiorPages', {
      enumerable: true,
      configurable: true,
      get: (): readonly InteriorPage[] => {
        access.note(starvedPage.response.failure?.message);
        return readable;
      },
    });
  }

  const starvedProbe = uaProbes?.find((probe) => carriesNoEvidence(probe.response.failure));
  if (starvedProbe !== undefined) {
    Object.defineProperty(context, 'uaProbes', {
      enumerable: true,
      configurable: true,
      get: (): readonly UaProbe[] | null => {
        access.note(starvedProbe.response.failure?.message);
        return uaProbes;
      },
    });
  }
}

/** The parts of the context that hold the content of the page under test. */
const PAGE_CONTENT_KEYS = ['document', 'html', 'text', 'headings', 'jsonLd'] as const;

/**
 * Record each read of the content of a block page: a check that reads it has
 * measured nothing. The check that grades the block reads `pageAccess` and
 * `home`, which stay plain.
 */
function recordContentReads(context: ScanContext, access: ResourceAccess, reason: string): void {
  for (const key of PAGE_CONTENT_KEYS) {
    const value = context[key];
    Object.defineProperty(context, key, {
      enumerable: true,
      configurable: true,
      get: (): unknown => {
        access.note(reason);
        return value;
      },
    });
  }
}

/**
 * Everything a scan learns about an ORIGIN, as opposed to a page on it.
 *
 * Of the forty-odd requests a scan makes, one is the page under test and the
 * rest are about the site: robots.txt, the sitemap, the soft-404 probe, the
 * trust pages, the AI user-agent probes, the well-known documents, a sample of
 * interior pages. A scanner that audits many pages of one site should fetch
 * all of that once and reuse it, which is what `scanOrigin` and `scanPage`
 * expose. This object is that reusable half. Its responses are kept RAW: the
 * read-recording getters that mark a starved check `unmeasured` are installed
 * per page context, because each page scan has its own recorder.
 */
export interface OriginContext {
  readonly origin: string;
  readonly finalOrigin: string;
  readonly home: HttpResponse;
  readonly resources: ResourceMap;
  readonly linkedApiDescriptions: readonly HttpResponse[];
  readonly fixedPages: FixedPages;
  readonly trustPagesVerified: ScanContext['trustPagesVerified'];
  readonly uaProbes: readonly UaProbe[] | null;
  readonly sampled: readonly InteriorPage[];
  readonly readable: readonly InteriorPage[];
  readonly openapi: OpenApiSummary | null;
  readonly warnings: string[];
  /**
   * Requests of the origin scan that stayed rate limited (HTTP 429), so the
   * checks that read them are unmeasured. The origin scan sets it. A page scan
   * can run on another client, so it reads the count here, not from its client.
   */
  rateLimited: number;
  /** Set by the origin scan when probing is on. Page contexts carry it over. */
  mcpReport: McpReport | null;
  readonly probes: OriginProbes;
}

function freshProbes(): OriginProbes {
  return { links: new Map(), apiError: null, jsonRpc: null };
}

/** Bytes an AI user-agent probe reads: status plus enough body to recognise a challenge page. */
const UA_PROBE_BYTES = 64 * 1024;

/**
 * An origin whose homepage gave nothing to build on: no answer, a block, or a
 * consent or login page on another site. The scan fetched nothing else.
 */
export interface UnreachedOrigin {
  readonly reached: false;
  readonly home: HttpResponse;
  /** The block that the homepage answered with, or null when it did not answer. */
  readonly homeAccess: PageAccess | null;
  /** The host of the consent or login page where the homepage landed. */
  readonly gate?: string;
}

/** Fetch the origin-level half of a scan. Never throws; an unreachable homepage gives an `UnreachedOrigin`. */
export async function buildOriginContext(
  http: HttpClient,
  origin: string,
  options: ResolvedReadinessOptions,
): Promise<OriginContext | UnreachedOrigin> {
  const warnings: string[] = [];
  const caps = capsFor(options);
  const home = await http.get(origin, { maxBytes: caps.html });

  // Stop here when the front door did not answer at all, or stayed rate
  // limited. Everything below is a fan-out of some forty requests whose results
  // a caller will never see, because the scan is about to be rejected.
  if (home.failure !== null) return { reached: false, home, homeAccess: null };

  const gate = gateHost(home);
  if (gate !== null) return { reached: false, home, homeAccess: null, gate };

  const rateLimitedBefore = http.rateLimited;
  const finalOrigin = originOf(home.url) ?? origin;
  if (landedElsewhere(origin, home.url)) {
    warnings.push(
      `the homepage redirected to ${home.url}: a redirect to another path or domain can depend on ` +
        'the location of the scanner, so a scan from another location can read another page',
    );
  }
  const homeDocument = okDocument(home);

  // A block page says nothing about the other paths, and forty more requests
  // to a site that refused the first one would only confirm the refusal.
  const homeAccess = classifyAccess(home, homeDocument.text.length);
  if (homeAccess.access !== 'ok') return { reached: false, home, homeAccess };
  if (home.ok && home.truncated) {
    warnings.push('the homepage was larger than the response cap and was read only in part');
  }

  // One fan-out. Interior pages depend only on the homepage's links, so they
  // go out alongside the well-known documents rather than in a second wave
  // after them; two waves cost a whole round of latency on every scan.
  const getPage = sharedPageGetter(http, caps.html);
  const homeLinks = {
    document: homeDocument,
    finalOrigin,
    homeUrl: home.url,
    homeText: normalisedText(home),
  };
  const [resources, linkedApiDescriptions, { fixedPages, trustPagesVerified }, uaProbes, sampled] =
    await Promise.all([
      fetchWellKnownResources(http, finalOrigin, caps),
      fetchLinkedApiDescriptions(http, home, [origin, finalOrigin], caps.openapi),
      fetchFixedPages(http, { origin, finalOrigin, finalUrl: home.url }, caps, {
        getPage,
        homeLinks,
      }),
      options.uaProbes
        ? fetchUaProbes(http, origin, Math.min(caps.html, UA_PROBE_BYTES))
        : Promise.resolve(null),
      sampleInteriorPages(getPage, {
        document: homeDocument,
        origin,
        finalUrl: home.url,
        limit: options.interiorPageLimit,
      }),
    ]);
  const readable = sampled.filter((page) => !carriesNoEvidence(page.response.failure));
  const graded = gradeUaProbeRateLimits(uaProbes, http.rateLimited - rateLimitedBefore);

  // Validation runs a JSON-schema validator over a stranger's document, so it
  // is bounded like a request is; a document that takes longer than one is
  // reported as unparseable rather than allowed to hold the scan.
  const candidates = openApiResponses(resources, linkedApiDescriptions);
  const openapi = await boundedOpenApi(http, candidates, options.timeoutMs, warnings);

  return {
    origin,
    finalOrigin,
    home,
    resources,
    linkedApiDescriptions,
    fixedPages,
    trustPagesVerified,
    uaProbes: graded.uaProbes,
    sampled,
    readable,
    openapi,
    warnings,
    rateLimited: graded.rateLimited,
    mcpReport: null,
    probes: freshProbes(),
  };
}

/**
 * Decide what an HTTP 429 to an AI user-agent probe means.
 *
 * When no request with the scanner's own user agent got a 429 in the same
 * fan-out, the site singled out the AI user agents. That is a block, and
 * `agent-ua-reachability` must grade it. Only when the baseline requests were
 * rate limited too does the 429 say nothing about the agents.
 *
 * @param fanOutRateLimited the rate-limited requests of the whole fan-out,
 *   the probes included
 */
function gradeUaProbeRateLimits(
  uaProbes: readonly UaProbe[] | null,
  fanOutRateLimited: number,
): { uaProbes: readonly UaProbe[] | null; rateLimited: number } {
  if (uaProbes === null) return { uaProbes, rateLimited: fanOutRateLimited };
  const isRateLimited = (probe: UaProbe): boolean =>
    probe.response.failure?.kind === 'rate-limited';
  const probeCount = uaProbes.filter(isRateLimited).length;
  const baselineRateLimited = fanOutRateLimited > probeCount;
  if (probeCount === 0 || baselineRateLimited) {
    return { uaProbes, rateLimited: fanOutRateLimited };
  }
  return {
    uaProbes: uaProbes.map((probe) =>
      isRateLimited(probe) ? { ...probe, response: { ...probe.response, failure: null } } : probe,
    ),
    rateLimited: fanOutRateLimited - probeCount,
  };
}

/** The page half of a scan: one response, read against an origin's material. */
export interface PageUnderTest {
  readonly url: string;
  readonly response: HttpResponse;
}

/**
 * Assemble the context the checks read, for one page on a scanned origin.
 *
 * The read-recording getters go on THIS object and on a fresh copy of the
 * resource map: copying a wrapped object fires every getter once at build
 * time and hands the checks plain values, which records nothing, so the
 * origin keeps raw responses and each page wraps its own.
 */
export function buildPageContext(
  http: HttpClient,
  originContext: OriginContext,
  page: PageUnderTest,
  options: ResolvedReadinessOptions,
): ScanContext {
  const access = createResourceAccess();
  const resources: ResourceMap = { ...originContext.resources };
  recordReadsOn(resources, resources, access);

  const { fixedPages, sampled, readable, uaProbes } = originContext;
  const { sitemap, ...pageResponses } = fixedPages;
  const html = page.response.ok ? page.response.body : '';
  const document = okDocument(page.response);
  const warnings = [...originContext.warnings];
  if (page.response !== originContext.home && page.response.ok && page.response.truncated) {
    warnings.push(`${page.url} was larger than the response cap and was read only in part`);
  }
  const pageAccess = classifyAccess(page.response, document.text.length);
  const pageBlock =
    pageAccess.access === 'ok'
      ? null
      : `${page.url} answered the scanner with ${describeBlock(pageAccess)}`;
  if (pageBlock !== null) {
    warnings.push(`${pageBlock}, so the checks of its content were not measured`);
  }

  const context: ScanContext = {
    origin: originContext.origin,
    finalOrigin: originContext.finalOrigin,
    http,
    budget: http.budget,
    options,
    page: page.response,
    originHome: originContext.home,
    pageAccess,
    robots: fixedPages.robots,
    notFound: fixedPages.notFound,
    typedNotFound: fixedPages.typedNotFound,
    markdown: fixedPages.markdown,
    sitemap,
    about: fixedPages.about,
    contact: fixedPages.contact,
    privacy: fixedPages.privacy,
    trustPagesVerified: originContext.trustPagesVerified,
    resources,
    linkedApiDescriptions: originContext.linkedApiDescriptions,
    uaProbes,
    interiorPages: readable,
    access,
    originProbes: originContext.probes,
    document,
    html,
    text: document.text,
    headings: document.headings(),
    jsonLd: summarizeJsonLd(document),
    openapi: originContext.openapi,
    mcpReport: originContext.mcpReport,
    pageProbe: null,
    warnings,
  };

  // On the context itself, because a check reads `context.robots`, not the
  // object it was copied from.
  recordReadsOn(context, pageResponses, access);
  // A page the budget refused carries no evidence about the site, so it must
  // not be graded. Dropping it silently was worse than grading it: the check
  // then reported "no same-origin interior links found on the homepage", a
  // positive claim about a site whose links the scan simply stopped following.
  // Recording the read instead makes it `na` and `unmeasured`, like every
  // other check starved of a request.
  recordGroupReads(context, access, { sampled, readable, uaProbes });
  recordLinkedReads(context, access, originContext.linkedApiDescriptions);
  if (pageBlock !== null) recordContentReads(context, access, pageBlock);
  return context;
}

async function fetchWellKnownResources(
  http: HttpClient,
  origin: string,
  caps: Readonly<Record<DocumentKind, number>>,
): Promise<ResourceMap> {
  const keys = Object.keys(RESOURCE_PATHS) as ResourceKey[];
  const settled = await Promise.all(
    keys.map(async (key) => {
      const response = await http.get(`${origin}${RESOURCE_PATHS[key]}`, {
        maxBytes: caps[RESOURCE_KINDS[key]],
      });
      return [key, response] as const;
    }),
  );
  return Object.fromEntries(settled) as ResourceMap;
}

/**
 * Fetch the API descriptions the homepage's `Link` header names.
 *
 * A target that is one of the fixed OpenAPI paths is skipped, because the
 * well-known fan-out already fetches it. The fixed paths count on the final
 * origin too: a homepage that redirects to `www` resolves `</openapi.json>`
 * there, and the apex path usually redirects to the same document.
 */
async function fetchLinkedApiDescriptions(
  http: HttpClient,
  home: HttpResponse,
  origins: readonly string[],
  maxBytes: number,
): Promise<HttpResponse[]> {
  const fetched = new Set(
    origins.flatMap((origin) => OPENAPI_KEYS.map((key) => `${origin}${RESOURCE_PATHS[key]}`)),
  );
  const urls = apiDescriptionLinks(home.headers.get('link'), home.url, fetched);
  return Promise.all(urls.map((url) => http.get(url, { maxBytes })));
}

/**
 * Policy refusals that a public client meets too: the target is not on the
 * public web. The site chose that target, so the refusal is a fact about the
 * site and grades like a target that did not answer.
 */
const SITE_DEFECT_REFUSALS: ReadonlySet<string> = new Set(['non-public-address', 'local-hostname']);

function wasRefusedByScanner(response: HttpResponse): boolean {
  const { failure } = response;
  if (failure === null || !carriesNoEvidence(failure)) return false;
  return !(failure.kind === 'refused' && SITE_DEFECT_REFUSALS.has(failure.reason ?? ''));
}

/**
 * A Link target that the scanner refused is a document the scan did not read,
 * so a check that reads the list is marked unmeasured, like a check that reads
 * a refused well-known document.
 */
function recordLinkedReads(
  context: ScanContext,
  access: ResourceAccess,
  linked: readonly HttpResponse[],
): void {
  if (!linked.some((response) => wasRefusedByScanner(response))) return;
  Object.defineProperty(context, 'linkedApiDescriptions', {
    enumerable: true,
    configurable: true,
    get: (): readonly HttpResponse[] => {
      access.note();
      return linked;
    },
  });
}

export interface FixedPages {
  readonly robots: HttpResponse;
  readonly notFound: HttpResponse;
  readonly typedNotFound: HttpResponse;
  readonly markdown: HttpResponse;
  readonly sitemap: SitemapReport;
  readonly about: HttpResponse;
  readonly contact: HttpResponse;
  readonly privacy: HttpResponse;
}

/** The typed origin, and the origin and URL where the homepage landed. */
interface Landing {
  readonly origin: string;
  readonly finalOrigin: string;
  readonly finalUrl: string;
}

/** What the homepage tells the trust-page lookup: its links and where it landed. */
interface HomeLinks {
  readonly document: HtmlDocument;
  readonly finalOrigin: string;
  readonly homeUrl: string;
  /** The homepage text, to tell a link back to the homepage from a real page. */
  readonly homeText: string;
}

/** A GET of an HTML page at the scan's HTML cap. */
type PageGetter = (url: string) => Promise<HttpResponse>;

/**
 * One request per URL for the trust lookup and the interior sample together.
 * A footer link to `/company/about` is usually both a trust page and a sample.
 */
function sharedPageGetter(http: HttpClient, maxBytes: number): PageGetter {
  const pending = new Map<string, Promise<HttpResponse>>();
  return (url) => {
    const known = pending.get(url);
    if (known !== undefined) return known;
    const request = http.get(url, { maxBytes });
    pending.set(url, request);
    return request;
  };
}

type TrustVerdicts = ScanContext['trustPagesVerified'];

interface TrustPattern {
  /** The root paths to try, primary first. */
  readonly paths: readonly [string, ...string[]];
  /** A last path segment that names this page. */
  readonly slug: RegExp;
  /** Link text that is the name of this page, and not a sentence that starts with it. */
  readonly text: RegExp;
}

const TRUST_PATTERNS: Readonly<Record<TrustPageKind, TrustPattern>> = {
  about: {
    paths: ['/about', '/about-us'],
    slug: /^about(?:[-_]us)?$/i,
    text: /^about(?:\s+us)?$/i,
  },
  contact: {
    paths: ['/contact', '/contact-us'],
    slug: /^contact(?:[-_]us)?$/i,
    text: /^contact(?:\s+us)?$/i,
  },
  privacy: {
    paths: ['/privacy', '/privacy-policy'],
    slug: /^privacy(?:[-_](?:policy|notice|statement))?$/i,
    text: /^privacy(?:\s+(?:policy|notice|statement))?$/i,
  },
};

/**
 * Trust pages sit near the top of a site. A link deeper than this that says
 * "Privacy" is an article about privacy, not the site's own policy.
 */
const MAX_TRUST_LINK_DEPTH = 2;

/**
 * A slug alone names the page only one level down: `/blog/privacy` is a post,
 * and `/privacy` is the policy.
 */
const MAX_SLUG_ONLY_DEPTH = 1;

/** A first path segment such as `en`, `nl` or `en-US`. */
const LOCALE_SEGMENT = /^([a-z]{2})(?:[-_][A-Za-z]{2,4})?$/;

async function fetchFixedPages(
  http: HttpClient,
  { origin, finalOrigin, finalUrl }: Landing,
  caps: Readonly<Record<DocumentKind, number>>,
  { getPage, homeLinks }: { readonly getPage: PageGetter; readonly homeLinks: HomeLinks },
): Promise<{ readonly fixedPages: FixedPages; readonly trustPagesVerified: TrustVerdicts }> {
  const probePath = `/honeyguide-probe-${Date.now().toString(36)}`;
  // A crawler that follows the homepage redirect reads the files on that host,
  // so every request here goes to `finalOrigin`. The exception is a trust page
  // that only the typed host has after a redirect to another site.
  const movedSite = !isSameSite(origin, finalOrigin);
  const trustPage = async (kind: TrustPageKind): Promise<TrustLookup> => {
    const { homeText } = homeLinks;
    const landed = await firstRealPage(getPage, trustPageUrls(kind, origin, homeLinks), homeText);
    if (landed.real || !movedSite) return landed;
    const kept = await firstRealPage(getPage, typedHostUrls(kind, origin), homeText);
    // A redirect away from the typed host is not a page of the typed host.
    return kept.real && isSameSite(origin, kept.response.url) ? kept : landed;
  };
  const robotsRequest = http.get(`${finalOrigin}/robots.txt`, { maxBytes: caps.text });
  // The sitemap waits for robots.txt only, because the URLs it declares come first.
  const sitemapRequest = robotsRequest.then(async (robots) =>
    fetchSitemap(http, {
      origin,
      finalOrigin,
      declared: robots.ok ? parseRobots(robots.body, finalOrigin).sitemaps() : [],
      maxBytes: caps.text,
    }),
  );
  const [robots, notFound, markdown, sitemap, about, contact, privacy] = await Promise.all([
    robotsRequest,
    http.get(`${finalOrigin}${probePath}`, { maxBytes: caps.html }),
    http.get(finalUrl, { headers: { accept: 'text/markdown' }, maxBytes: caps.text }),
    sitemapRequest,
    trustPage('about'),
    trustPage('contact'),
    trustPage('privacy'),
  ]);

  // The typed host has its own page for a missing path, so a trust page from
  // that host needs that page as the reference.
  const fromTypedHost = [about, contact, privacy].some(
    (lookup) => movedSite && lookup.real && isSameSite(origin, lookup.response.url),
  );
  const typedNotFound = fromTypedHost
    ? await http.get(`${origin}${probePath}`, { maxBytes: caps.html })
    : notFound;

  // A page that matches a soft-404 page is the fallback of its host for any path.
  const fallbackTexts = [notFound, typedNotFound]
    .filter((missing) => missing.ok)
    .map((missing) => normalisedText(missing));
  const verified = (lookup: TrustLookup): boolean =>
    lookup.real && !fallbackTexts.includes(normalisedText(lookup.response));
  return {
    fixedPages: {
      robots,
      notFound,
      typedNotFound,
      markdown,
      sitemap,
      about: about.response,
      contact: contact.response,
      privacy: privacy.response,
    },
    trustPagesVerified: {
      about: verified(about),
      contact: verified(contact),
      privacy: verified(privacy),
    },
  };
}

/**
 * Where to look for one trust page, in order: the page the homepage links to,
 * the fixed root paths, then the primary path under the homepage's locale.
 *
 * The link comes first because it is the URL that the site itself uses. No
 * fixed root path reaches an about page at `/en-US/about`.
 */
function trustPageUrls(
  kind: TrustPageKind,
  origin: string,
  homeLinks: HomeLinks,
): readonly [string, ...string[]] {
  const { paths } = TRUST_PATTERNS[kind];
  const locale = localePrefix(homeLinks);
  // The fixed paths go to the host where the homepage landed, like every other request.
  const rooted = paths.map((path) => `${homeLinks.finalOrigin}${path}`);
  // Only the primary path under the locale: each extra guess is one more
  // sequential request on a site that has no such page.
  const localized = locale === null ? [] : [`${homeLinks.finalOrigin}/${locale}${paths[0]}`];
  const first =
    linkedTrustPage(kind, origin, homeLinks, locale) ?? `${homeLinks.finalOrigin}${paths[0]}`;
  const rest = [...rooted, ...localized].filter((url) => url !== first);
  return [first, ...rest];
}

/** The fixed root paths of one trust page on the host that the user gave. */
function typedHostUrls(kind: TrustPageKind, origin: string): readonly [string, ...string[]] {
  const [primary, ...variants] = TRUST_PATTERNS[kind].paths;
  return [`${origin}${primary}`, ...variants.map((path) => `${origin}${path}`)];
}

/** The first same-origin homepage link that names this trust page, if any. */
function linkedTrustPage(
  kind: TrustPageKind,
  origin: string,
  homeLinks: HomeLinks,
  locale: string | null,
): string | null {
  const pattern = TRUST_PATTERNS[kind];
  for (const link of homeLinks.document.links()) {
    // A relative link resolves against the page it is on. On a homepage that
    // redirects to `/en-US/`, `about` means `/en-US/about`, not `/about`.
    const candidate = internalPath(link.href, origin, homeLinks.homeUrl);
    if (candidate !== null && namesTrustPage(pattern, link.text, candidate.path, locale)) {
      return candidate.url;
    }
  }
  return null;
}

/** Does this link name the trust page, by its text or by its path after the locale? */
function namesTrustPage(
  pattern: TrustPattern,
  linkText: string,
  path: string,
  locale: string | null,
): boolean {
  const all = path.split('/').filter((segment) => segment !== '');
  const segments = locale !== null && all[0] === locale ? all.slice(1) : all;
  if (segments.length === 0 || segments.length > MAX_TRUST_LINK_DEPTH) return false;
  if (pattern.text.test(linkText.trim().replace(/\s+/g, ' '))) return true;
  return segments.length <= MAX_SLUG_ONLY_DEPTH && pattern.slug.test(segments.at(-1) ?? '');
}

/**
 * The first path segment of the homepage URL, when it is a locale.
 *
 * A two-letter segment is a locale only when the page language agrees with it:
 * `/en-US/` on an English page is one, `/my/` on an English page is not.
 */
function localePrefix(homeLinks: HomeLinks): string | null {
  const { pathname } = new URL(homeLinks.homeUrl);
  const first = pathname.split('/')[1] ?? '';
  const language = LOCALE_SEGMENT.exec(first)?.[1]?.toLowerCase();
  const pageLanguage = homeLinks.document.lang?.trim().slice(0, 2).toLowerCase();
  return language !== undefined && language === pageLanguage ? first : null;
}

/** One trust page lookup: the response, and whether it is a real page. */
interface TrustLookup {
  readonly response: HttpResponse;
  readonly real: boolean;
}

/**
 * The first of these URLs that gives a real page, tried in sequence because
 * most sites answer the first URL. A stub or a copy of the homepage does not
 * stop the search.
 */
async function firstRealPage(
  getPage: PageGetter,
  urls: readonly [string, ...string[]],
  homeText: string,
): Promise<TrustLookup> {
  const primary = await getPage(urls[0]);
  if (isRealPage(primary, homeText)) return { response: primary, real: true };
  for (const url of urls.slice(1)) {
    const variant = await getPage(url);
    if (isRealPage(variant, homeText)) return { response: variant, real: true };
  }
  return { response: primary, real: false };
}

function isRealPage(response: HttpResponse, homeText: string): boolean {
  if (!response.ok) return false;
  const text = normalisedText(response);
  return text.length >= TRUST_PAGE_MIN_CHARS && text !== homeText;
}

async function fetchUaProbes(
  http: HttpClient,
  origin: string,
  maxBytes: number,
): Promise<UaProbe[]> {
  return Promise.all(
    PROBE_USER_AGENTS.map(async ([name, userAgent]) => ({
      name,
      response: await http.get(origin, { headers: { 'user-agent': userAgent }, maxBytes }),
    })),
  );
}

interface InteriorSample {
  readonly document: HtmlDocument;
  readonly origin: string;
  readonly finalUrl: string;
  readonly limit: number;
}

async function sampleInteriorPages(
  getPage: PageGetter,
  sample: InteriorSample,
): Promise<InteriorPage[]> {
  const urls = sampleInternalLinks(sample.document, sample.origin, sample.finalUrl, sample.limit);
  return Promise.all(
    urls.map(async (url) => {
      const response = await getPage(url);
      return { url, response, document: okDocument(response) };
    }),
  );
}

/**
 * Pick same-origin, content-looking links from the homepage, preferring a
 * spread of first path segments so the sample is not four blog posts.
 *
 * Links are matched against the FINAL origin too: an apex that redirects to www
 * has links pointing at where it landed. A relative link resolves against the
 * final URL, because a homepage on `/en-us/` links to `guide` under that path.
 */
function sampleInternalLinks(
  document: HtmlDocument,
  origin: string,
  finalUrl: string,
  limit: number,
): string[] {
  const seenPaths = new Set<string>();
  const bySegment = new Map<string, string[]>();

  for (const link of document.links()) {
    const candidate = internalPath(link.href, origin, finalUrl);
    if (candidate === null || seenPaths.has(candidate.path)) continue;
    seenPaths.add(candidate.path);
    const segment = candidate.path.split('/')[1] ?? '';
    const bucket = bySegment.get(segment);
    if (bucket === undefined) bySegment.set(segment, [candidate.url]);
    else bucket.push(candidate.url);
  }

  // Round-robin across first segments, so the sample spans the site.
  const buckets = [...bySegment.values()];
  const chosen: string[] = [];
  while (chosen.length < limit && buckets.some((bucket) => bucket.length > 0)) {
    for (const bucket of buckets) {
      if (chosen.length >= limit) break;
      const next = bucket.shift();
      if (next !== undefined) chosen.push(next);
    }
  }
  return chosen;
}

function internalPath(
  href: string,
  origin: string,
  finalUrl: string,
): { url: string; path: string } | null {
  if (href.startsWith('#') || NON_HTTP_SCHEME.test(href)) return null;
  if (NON_CONTENT_EXTENSION.test(href)) return null;
  let url: URL;
  try {
    url = new URL(href, finalUrl);
  } catch {
    return null;
  }
  if (url.origin !== origin && url.origin !== originOf(finalUrl)) return null;
  const path = url.pathname.replace(/\/+$/, '');
  if (path === '') return null;
  // De-duplicate on the path so the sample is not four variants of one page,
  // but FETCH what the site linked to. Dropping the query turned
  // `/product?sku=A1` into `/product`, which on a query-addressed CMS is a URL
  // the site never published: the resulting 404 was then reported as the
  // site's failure to render interior pages.
  return { url: url.origin + path + url.search, path };
}

/**
 * The host of a consent or login page on another site, or null.
 *
 * Such a page must send the visitor back, so its URL carries a URL of a host
 * that the redirect passed.
 */
function gateHost(home: HttpResponse): string | null {
  if (isSameSite(home.requestedUrl, home.url)) return null;
  const passed = [home.requestedUrl, ...home.redirectChain].filter(
    (url) => !isSameSite(url, home.url),
  );
  const landed = new URL(home.url);
  for (const value of landed.searchParams.values()) {
    if (!URL.canParse(value) || !new URL(value).protocol.startsWith('http')) continue;
    if (passed.some((url) => isSameSite(url, value))) return landed.host;
  }
  return null;
}

/** True when the homepage landed on another site or on another path. */
function landedElsewhere(origin: string, finalUrl: string): boolean {
  return !isSameSite(origin, finalUrl) || new URL(finalUrl).pathname !== '/';
}

async function boundedOpenApi(
  http: HttpClient,
  candidates: readonly HttpResponse[],
  timeoutMs: number,
  warnings: string[],
): Promise<OpenApiSummary | null> {
  for (const response of candidates) {
    if (isCutOpenApi(response)) {
      warnings.push(
        `${response.url} was larger than the response cap, so the OpenAPI checks did not read it`,
      );
      continue;
    }
    try {
      const parsed = await http.budget.race(parseOpenApi(response), 'OpenAPI parse', timeoutMs);
      if (parsed !== null) return parsed;
    } catch (error) {
      warnings.push(`the OpenAPI document could not be parsed in time: ${errorMessage(error)}`);
    }
  }
  return null;
}
