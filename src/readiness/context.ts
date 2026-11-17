/**
 * Builds the shared context of a readiness scan. `docs/requests.md` lists each fetch: update
 * that list when you add a fetch. The homepage goes first and alone, so an origin that does not
 * answer gets one request, not forty.
 */

import { errorMessage } from '../errors.js';
import type { HtmlDocument } from '../html/document.js';
import type { HttpClient, HttpResponse } from '../net/http-client.js';
import { carriesNoEvidence, originOf } from '../net/http-client.js';
import { NO_ADDRESS_REASONS } from '../net/url-policy.js';
import { type McpReport } from './report.js';
import {
  RESOURCE_PATHS,
  type InteriorPage,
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
} from './scan-types.js';
import { apiDescriptionLinks } from './link-header.js';
import { classifyAccess } from './bot-protection.js';
import { fetchSitemap } from './sitemap.js';
import { summarizeJsonLd } from './analysis/json-ld.js';
import { OPENAPI_KEYS, isCutOpenApi, openApiResponses, parseOpenApi } from './analysis/openapi.js';
import { normalisedText, okDocument } from './analysis/pages.js';
import { parseRobots } from './analysis/robots.js';
import { isSameSite } from './analysis/site.js';
import { PROBE_USER_AGENTS } from './bots.js';
import { CONTENT_PAGE_MIN_CHARS } from './limits.js';

type DocumentKind = 'html' | 'text' | 'json' | 'openapi';

const TEXT_CEILING_BYTES = 1024 * 1024;
const JSON_CEILING_BYTES = 512 * 1024;

/**
 * The byte cap for each kind of document. Each cap derives from `maxResponseBytes`. `openapi` uses
 * the page cap: the document of a public API can be megabytes.
 */
function capsFor(options: ResolvedReadinessOptions): Readonly<Record<DocumentKind, number>> {
  const pageCap = options.maxResponseBytes;
  return {
    html: pageCap,
    text: Math.min(pageCap, TEXT_CEILING_BYTES),
    json: Math.min(pageCap, JSON_CEILING_BYTES),
    openapi: pageCap,
  };
}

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

interface ReadNote {
  readonly access: ResourceAccess;
  readonly reason?: string | undefined;
}

/** Replace `target[key]` with a getter that gives `value` and records the read. */
function recordRead(target: object, key: PropertyKey, value: unknown, note: ReadNote): void {
  Object.defineProperty(target, key, {
    enumerable: true,
    configurable: true,
    get: (): unknown => {
      note.access.note(note.reason);
      return value;
    },
  });
}

/**
 * Put a recording getter on the refused responses only. The getters go on the object that a check
 * reads: a copy of that object calls each getter and records nothing.
 */
function recordReadsOn<T extends Readonly<Record<keyof T, HttpResponse>>>(
  target: T,
  responses: T,
  access: ResourceAccess,
): void {
  for (const key of Object.keys(responses) as (keyof T)[]) {
    const response = responses[key];
    if (!carriesNoEvidence(response.failure)) continue;
    recordRead(target, key, response, { access, reason: response.failure?.message });
  }
}

interface FanOutGroups {
  readonly sampled: readonly InteriorPage[];
  readonly readable: readonly InteriorPage[];
  readonly uaProbes: readonly UaProbe[] | null;
}

/**
 * Record the reads of the interior pages and the user-agent probes, which are arrays. A refused
 * probe has `ok: false`, which `agent-ua-reachability` would count as a block.
 */
function recordGroupReads(
  context: ScanContext,
  access: ResourceAccess,
  groups: FanOutGroups,
): void {
  const { sampled, readable, uaProbes } = groups;

  const starvedPage = sampled.find((page) => carriesNoEvidence(page.response.failure));
  if (starvedPage !== undefined) {
    const reason = starvedPage.response.failure?.message;
    recordRead(context, 'interiorPages', readable, { access, reason });
  }

  const starvedProbe = uaProbes?.find((probe) => carriesNoEvidence(probe.response.failure));
  if (starvedProbe !== undefined) {
    const reason = starvedProbe.response.failure?.message;
    recordRead(context, 'uaProbes', uaProbes, { access, reason });
  }
}

/**
 * The data of a scan about an origin, which each page scan uses. The responses are raw: each page
 * context installs its own read-recording getters.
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
  /** The origin requests that stayed rate limited. A page scan can run on another client. */
  rateLimited: number;
  mcpReport: McpReport | null;
  readonly probes: OriginProbes;
}

/** The bytes of an AI user-agent probe: sufficient to recognise a challenge page. */
const UA_PROBE_BYTES = 64 * 1024;

/** An origin whose homepage gave no usable page. The scan fetched nothing else. */
export interface UnreachedOrigin {
  readonly reached: false;
  readonly home: HttpResponse;
  readonly homeAccess: PageAccess;
  /** The host of the consent or login page where the homepage landed. */
  readonly gate?: string;
}

/** Fetch the origin-level half of a scan. Never throws. */
export async function buildOriginContext(
  http: HttpClient,
  origin: string,
  options: ResolvedReadinessOptions,
): Promise<OriginContext | UnreachedOrigin> {
  const warnings: string[] = [];
  const caps = capsFor(options);
  const home = await http.get(origin, { maxBytes: caps.html });

  const rateLimitedBefore = http.rateLimited;
  const finalOrigin = originOf(home.url) ?? origin;
  if (landedElsewhere(origin, home.url)) {
    warnings.push(
      `the homepage redirected to ${home.url}: a redirect to another path or domain can depend on ` +
        'the location of the scanner, so a scan from another location can read another page',
    );
  }
  const homeDocument = okDocument(home);

  const homeAccess = classifyAccess(home, homeDocument.text.length);
  if (homeAccess.access !== 'ok') return { reached: false, home, homeAccess };

  const gate = gateHost(home);
  if (gate !== null) return { reached: false, home, homeAccess, gate };

  if (home.ok && home.truncated) {
    warnings.push('the homepage was larger than the response cap and was read only in part');
  }
  // Each request below gets a refusal then, and no check grades a refusal.
  if (options.homepageOnly) http.budget.stopRequests();
  else options.onProgress({ phase: 'site' });

  // The interior pages depend only on the links of the homepage, so they go in the same set of
  // parallel requests as the well-known documents.
  const getPage = sharedPageGetter(http, caps.html);
  const landing: Landing = {
    origin,
    finalOrigin,
    homeUrl: home.url,
    document: homeDocument,
    homeText: normalisedText(home),
  };
  const [resources, linkedApiDescriptions, { fixedPages, trustPagesVerified }, uaProbes, sampled] =
    await Promise.all([
      fetchWellKnownResources(http, finalOrigin, caps),
      fetchLinkedApiDescriptions(http, home, [origin, finalOrigin], caps.openapi),
      fetchFixedPages(http, landing, caps, getPage),
      options.uaProbes
        ? fetchUaProbes(http, origin, Math.min(caps.html, UA_PROBE_BYTES))
        : Promise.resolve(null),
      sampleInteriorPages(getPage, landing, options.interiorPageLimit),
    ]);
  const readable = sampled.filter((page) => !carriesNoEvidence(page.response.failure));
  const graded = gradeUaProbeRateLimits(uaProbes, http.rateLimited - rateLimitedBefore);

  // The validator runs on a remote document, so it has a time limit.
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
    probes: { links: new Map(), apiError: null, jsonRpc: null },
  };
}

/**
 * Decide what an HTTP 429 to an AI user-agent probe means. When no request with the user agent of
 * the scanner got a 429, the site singled out the AI user agents: a block.
 *
 * @param fanOutRateLimited the rate-limited requests of the origin scan, the probes included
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

export interface PageUnderTest {
  readonly url: string;
  readonly response: HttpResponse;
}

/** Build the context that the checks read, for one page on a scanned origin. */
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

  const context: ScanContext = {
    origin: originContext.origin,
    finalOrigin: originContext.finalOrigin,
    http,
    budget: http.budget,
    options,
    page: page.response,
    originHome: originContext.home,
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

  // On the context itself, because a check reads `context.robots`.
  recordReadsOn(context, pageResponses, access);
  // A page that the budget refused carries no evidence. The recorded read makes the check `na` and
  // `unmeasured`.
  recordGroupReads(context, access, { sampled, readable, uaProbes });
  recordLinkedReads(context, access, originContext.linkedApiDescriptions);
  recordTrustReads(context, access, [fixedPages.notFound, fixedPages.typedNotFound]);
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
 * Fetch the API descriptions that the `Link` header of the homepage names. A target on a fixed
 * OpenAPI path is skipped, because the origin scan already fetches it.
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
 * The policy refusals that a public client gets too. The site selected the target, so the refusal
 * grades like a target that did not answer.
 */
const SITE_DEFECT_REFUSALS: ReadonlySet<string> = new Set([
  'non-public-address',
  'local-hostname',
  ...NO_ADDRESS_REASONS,
]);

function wasRefusedByScanner(response: HttpResponse): boolean {
  const { failure } = response;
  if (failure === null || !carriesNoEvidence(failure)) return false;
  return !(failure.kind === 'refused' && SITE_DEFECT_REFUSALS.has(failure.reason ?? ''));
}

/** A check that reads a refused Link target becomes unmeasured. */
function recordLinkedReads(
  context: ScanContext,
  access: ResourceAccess,
  linked: readonly HttpResponse[],
): void {
  if (!linked.some((response) => wasRefusedByScanner(response))) return;
  recordRead(context, 'linkedApiDescriptions', linked, { access });
}

/** The trust verdicts compare each page with the soft-404 page, so they need its response. */
function recordTrustReads(
  context: ScanContext,
  access: ResourceAccess,
  notFound: readonly HttpResponse[],
): void {
  const refused = notFound.find((response) => carriesNoEvidence(response.failure));
  if (refused === undefined) return;
  const reason = refused.failure?.message;
  recordRead(context, 'trustPagesVerified', context.trustPagesVerified, { access, reason });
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

/** Where the homepage request landed, and the homepage that it gave. */
interface Landing {
  /** The origin that the caller typed. */
  readonly origin: string;
  readonly finalOrigin: string;
  readonly homeUrl: string;
  readonly document: HtmlDocument;
  /** The homepage text, to tell a link back to the homepage from a real page. */
  readonly homeText: string;
}

type PageGetter = (url: string) => Promise<HttpResponse>;

/** One request for each URL: a footer link is often a trust page and an interior sample. */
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
  readonly paths: readonly [string, ...string[]];
  readonly slug: RegExp;
  /** The link text that is the name of this page, not a sentence that starts with it. */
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

/** A deeper link that says "Privacy" is an article about privacy, not the policy of the site. */
const MAX_TRUST_LINK_DEPTH = 2;

/** A slug alone names the page only one level down: `/blog/privacy` is a post. */
const MAX_SLUG_ONLY_DEPTH = 1;

const LOCALE_SEGMENT = /^([a-z]{2})(?:[-_][A-Za-z]{2,4})?$/;

async function fetchFixedPages(
  http: HttpClient,
  landing: Landing,
  caps: Readonly<Record<DocumentKind, number>>,
  getPage: PageGetter,
): Promise<{ readonly fixedPages: FixedPages; readonly trustPagesVerified: TrustVerdicts }> {
  const { origin, finalOrigin } = landing;
  const probePath = `/honeyguide-probe-${Date.now().toString(36)}`;
  const robotsRequest = http.get(`${finalOrigin}/robots.txt`, { maxBytes: caps.text });
  const sitemapRequest = robotsRequest.then(async (robots) =>
    fetchSitemap(http, {
      origin,
      finalOrigin,
      declared: robots.ok ? parseRobots(robots.body, finalOrigin).sitemaps() : [],
      maxBytes: caps.text,
    }),
  );
  const [robots, notFound, markdown, sitemap, trust] = await Promise.all([
    robotsRequest,
    http.get(`${finalOrigin}${probePath}`, { maxBytes: caps.html }),
    http.get(landing.homeUrl, { headers: { accept: 'text/markdown' }, maxBytes: caps.text }),
    sitemapRequest,
    findTrustPages(getPage, landing),
  ]);

  // The typed host has its own page for a missing path, so a trust page from that host needs that
  // page as the reference.
  const movedSite = !isSameSite(origin, finalOrigin);
  const fromTypedHost = Object.values(trust).some(
    (lookup) => movedSite && lookup.real && isSameSite(origin, lookup.response.url),
  );
  const typedNotFound = fromTypedHost
    ? await http.get(`${origin}${probePath}`, { maxBytes: caps.html })
    : notFound;

  return {
    fixedPages: {
      robots,
      notFound,
      typedNotFound,
      markdown,
      sitemap,
      about: trust.about.response,
      contact: trust.contact.response,
      privacy: trust.privacy.response,
    },
    trustPagesVerified: verifyTrustPages(trust, [notFound, typedNotFound]),
  };
}

type TrustLookups = Readonly<Record<TrustPageKind, TrustLookup>>;

/**
 * Find the about, contact and privacy pages. A crawler follows the homepage redirect, so each
 * request goes to `finalOrigin`. The exception is a trust page that only the typed host has after
 * a redirect to another site.
 */
async function findTrustPages(getPage: PageGetter, landing: Landing): Promise<TrustLookups> {
  const { origin, homeText } = landing;
  const movedSite = !isSameSite(origin, landing.finalOrigin);
  const find = async (kind: TrustPageKind): Promise<TrustLookup> => {
    const landed = await firstRealPage(getPage, trustPageUrls(kind, landing), homeText);
    if (landed.real || !movedSite) return landed;
    const kept = await firstRealPage(getPage, typedHostUrls(kind, origin), homeText);
    // A redirect away from the typed host is not a page of the typed host.
    return kept.real && isSameSite(origin, kept.response.url) ? kept : landed;
  };
  const [about, contact, privacy] = await Promise.all([
    find('about'),
    find('contact'),
    find('privacy'),
  ]);
  return { about, contact, privacy };
}

/** A page that matches a soft-404 page is the fallback of its host, not a trust page. */
function verifyTrustPages(trust: TrustLookups, notFound: readonly HttpResponse[]): TrustVerdicts {
  const fallbackTexts = notFound
    .filter((missing) => missing.ok)
    .map((missing) => normalisedText(missing));
  const verified = (lookup: TrustLookup): boolean =>
    lookup.real && !fallbackTexts.includes(normalisedText(lookup.response));
  return {
    about: verified(trust.about),
    contact: verified(trust.contact),
    privacy: verified(trust.privacy),
  };
}

/**
 * The URLs of one trust page, in order: the link on the homepage (the URL that the site uses), the
 * fixed root paths, then the primary path under the locale.
 */
function trustPageUrls(kind: TrustPageKind, landing: Landing): readonly [string, ...string[]] {
  const { paths } = TRUST_PATTERNS[kind];
  const { finalOrigin } = landing;
  const locale = localePrefix(landing);
  const rooted = paths.map((path) => `${finalOrigin}${path}`);
  // Only the primary path: each more path is one more request in sequence.
  const localized = locale === null ? [] : [`${finalOrigin}/${locale}${paths[0]}`];
  const first = linkedTrustPage(kind, landing, locale) ?? `${finalOrigin}${paths[0]}`;
  const rest = [...rooted, ...localized].filter((url) => url !== first);
  return [first, ...rest];
}

function typedHostUrls(kind: TrustPageKind, origin: string): readonly [string, ...string[]] {
  const [primary, ...variants] = TRUST_PATTERNS[kind].paths;
  return [`${origin}${primary}`, ...variants.map((path) => `${origin}${path}`)];
}

function linkedTrustPage(
  kind: TrustPageKind,
  landing: Landing,
  locale: string | null,
): string | null {
  const pattern = TRUST_PATTERNS[kind];
  for (const link of landing.document.links()) {
    // On a homepage that redirects to `/en-US/`, the relative link `about` means `/en-US/about`.
    const candidate = internalPath(link.href, landing.origin, landing.homeUrl);
    if (candidate !== null && namesTrustPage(pattern, link.text, candidate.path, locale)) {
      return candidate.url;
    }
  }
  return null;
}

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
 * The first path segment of the homepage URL, when it is a locale. The page language must agree:
 * `/my/` on an English page is not a locale.
 */
function localePrefix(landing: Landing): string | null {
  const { pathname } = new URL(landing.homeUrl);
  const first = pathname.split('/')[1] ?? '';
  const language = LOCALE_SEGMENT.exec(first)?.[1]?.toLowerCase();
  const pageLanguage = landing.document.lang?.trim().slice(0, 2).toLowerCase();
  return language !== undefined && language === pageLanguage ? first : null;
}

interface TrustLookup {
  readonly response: HttpResponse;
  readonly real: boolean;
}

/** The first of these URLs that gives a real page. In sequence: most sites answer the first. */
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
  return text.length >= CONTENT_PAGE_MIN_CHARS && text !== homeText;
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

async function sampleInteriorPages(
  getPage: PageGetter,
  landing: Landing,
  limit: number,
): Promise<InteriorPage[]> {
  const urls = sampleInternalLinks(landing, limit);
  return Promise.all(
    urls.map(async (url) => {
      const response = await getPage(url);
      return { url, response, document: okDocument(response) };
    }),
  );
}

/** Select same-origin content links from the homepage, spread over the first path segments. */
function sampleInternalLinks(landing: Landing, limit: number): string[] {
  const buckets = [...linksBySegment(landing).values()];
  const chosen: string[] = [];
  // Round robin: one link from each segment in turn, until the limit or the links run out.
  for (let round = 0; chosen.length < limit; round += 1) {
    const next = buckets.flatMap((bucket) => bucket[round] ?? []);
    if (next.length === 0) break;
    chosen.push(...next.slice(0, limit - chosen.length));
  }
  return chosen;
}

/** The internal links of the homepage, each path once, grouped by the first path segment. */
function linksBySegment(landing: Landing): Map<string, string[]> {
  const seenPaths = new Set<string>();
  const bySegment = new Map<string, string[]>();
  for (const link of landing.document.links()) {
    const candidate = internalPath(link.href, landing.origin, landing.homeUrl);
    if (candidate === null || seenPaths.has(candidate.path)) continue;
    seenPaths.add(candidate.path);
    const segment = candidate.path.split('/')[1] ?? '';
    const bucket = bySegment.get(segment);
    if (bucket === undefined) bySegment.set(segment, [candidate.url]);
    else bucket.push(candidate.url);
  }
  return bySegment;
}

function internalPath(
  href: string,
  origin: string,
  finalUrl: string,
): { url: string; path: string } | null {
  if (href.startsWith('#') || NON_HTTP_SCHEME.test(href)) return null;
  if (NON_CONTENT_EXTENSION.test(href)) return null;
  const url = URL.parse(href, finalUrl);
  if (url === null) return null;
  if (url.origin !== origin && url.origin !== originOf(finalUrl)) return null;
  const path = url.pathname.replace(/\/+$/, '');
  if (path === '') return null;
  // The request keeps the query: on a CMS that addresses pages by query, `/product` is not the URL
  // of `/product?sku=A1`.
  return { url: url.origin + path + url.search, path };
}

/**
 * The host of a consent or login page on another site, or null. Such a page must send the visitor
 * back, so its URL contains a URL of the first host.
 */
function gateHost(home: HttpResponse): string | null {
  if (isSameSite(home.requestedUrl, home.url)) return null;
  const passed = [home.requestedUrl, ...home.redirectChain].filter(
    (url) => !isSameSite(url, home.url),
  );
  const landed = new URL(home.url);
  for (const value of landed.searchParams.values()) {
    if (URL.parse(value)?.protocol.startsWith('http') !== true) continue;
    if (passed.some((url) => isSameSite(url, value))) return landed.host;
  }
  return null;
}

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
