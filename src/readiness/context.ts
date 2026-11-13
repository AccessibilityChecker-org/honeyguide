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
import { HtmlDocument } from '../html/document.js';
import type { HttpClient, HttpResponse } from '../net/http-client.js';
import { wasNeverSent } from '../net/http-client.js';
import {
  RESOURCE_PATHS,
  type InteriorPage,
  type McpReport,
  type OriginProbes,
  type ResourceKey,
  type ResourceAccess,
  type OpenApiSummary,
  type ResourceMap,
  type ResolvedReadinessOptions,
  type ScanContext,
  type SitemapReport,
  type UaProbe,
} from './types.js';
import { fetchSitemap } from './sitemap.js';
import { isSameSite, parseOpenApi, parseRobots, summarizeJsonLd } from './support.js';

/**
 * Real AI-agent user-agent strings the scanner FETCHES with, to test behaviour
 * (a WAF, a bot manager) rather than declarations in robots.txt.
 */
export const PROBE_USER_AGENTS: readonly (readonly [string, string])[] = [
  [
    'ClaudeBot',
    'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; ClaudeBot/1.0; +claudebot@anthropic.com)',
  ],
  [
    'GPTBot',
    'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; GPTBot/1.2; +https://openai.com/gptbot',
  ],
  [
    'PerplexityBot',
    'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; PerplexityBot/1.0; +https://perplexity.ai/perplexitybot)',
  ],
];

export const DEFAULT_USER_AGENT =
  'Honeyguide-Readiness/1.0 (+https://github.com/AccessibilityChecker-org/honeyguide)';

/**
 * Per-response byte caps by document kind.
 *
 * A well-known JSON document has no business being megabytes, so capping by
 * kind bounds a scan far more tightly than one global limit would. All three
 * derive from `maxResponseBytes`, so lowering that option genuinely lowers
 * every cap rather than being quietly overridden here.
 */
type DocumentKind = 'html' | 'text' | 'json';

const KIND_CEILINGS: Readonly<Record<DocumentKind, number>> = {
  html: Number.POSITIVE_INFINITY,
  text: 1024 * 1024,
  json: 512 * 1024,
};

function capsFor(options: ResolvedReadinessOptions): Readonly<Record<DocumentKind, number>> {
  const pageCap = options.maxResponseBytes;
  return {
    html: pageCap,
    text: Math.min(pageCap, KIND_CEILINGS.text),
    json: Math.min(pageCap, KIND_CEILINGS.json),
  };
}

/** Which kind each well-known resource is. */
const RESOURCE_KINDS: Readonly<Record<ResourceKey, DocumentKind>> = {
  llms: 'text',
  llmsFull: 'text',
  agentsMd: 'text',
  openapi: 'json',
  openapiWellKnown: 'json',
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
export function createResourceAccess(): ResourceAccess {
  let touchedUnfetched = false;
  return {
    reset(): void {
      touchedUnfetched = false;
    },
    note(): void {
      touchedUnfetched = true;
    },
    touched(): boolean {
      return touchedUnfetched;
    },
  };
}

/**
 * Did this response come back because nothing was sent to the target?
 *
 * Delegated to `wasNeverSent`, which reads the single exported list of failure
 * kinds. This function used to name the kinds itself and, like the refusal
 * counter in the HTTP client, it forgot `circuit-open`: once the breaker
 * abandoned an origin, every remaining resource was graded as a measured
 * absence instead of being marked unmeasured.
 */
function wasNeverFetched(response: HttpResponse): boolean {
  return wasNeverSent(response.failure);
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
    if (!wasNeverFetched(response)) continue;
    Object.defineProperty(target, key, {
      enumerable: true,
      configurable: true,
      get: (): HttpResponse => {
        access.note();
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

  if (readable.length < sampled.length) {
    Object.defineProperty(context, 'interiorPages', {
      enumerable: true,
      configurable: true,
      get: (): readonly InteriorPage[] => {
        access.note();
        return readable;
      },
    });
  }

  const starvedProbe = uaProbes?.some((probe) => wasNeverSent(probe.response.failure)) ?? false;
  if (starvedProbe) {
    Object.defineProperty(context, 'uaProbes', {
      enumerable: true,
      configurable: true,
      get: (): readonly UaProbe[] | null => {
        access.note();
        return uaProbes;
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
  readonly homeDocument: HtmlDocument;
  readonly resources: ResourceMap;
  readonly fixedPages: FixedPages;
  readonly uaProbes: readonly UaProbe[] | null;
  readonly sampled: readonly InteriorPage[];
  readonly readable: readonly InteriorPage[];
  readonly openapi: OpenApiSummary | null;
  readonly warnings: string[];
  /** Set by the origin scan when probing is on. Page contexts carry it over. */
  mcpReport: McpReport | null;
  readonly probes: OriginProbes;
}

function freshProbes(): OriginProbes {
  return { links: new Map(), apiError: null, jsonRpc: null };
}

/** Bytes an AI user-agent probe reads: status plus enough body to recognise a challenge page. */
const UA_PROBE_BYTES = 64 * 1024;

/** An origin whose homepage gave nothing to scan. The scan fetched nothing else. */
export interface UnreachedOrigin {
  readonly reached: false;
  readonly home: HttpResponse;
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

  // Stop here when the front door did not answer at all. Everything below is a
  // fan-out of some forty requests whose results a caller will never see,
  // because the scan is about to be rejected as unreachable.
  if (home.status === 0) return { reached: false, home };

  const gate = gateHost(home);
  if (gate !== null) return { reached: false, home, gate };

  const finalOrigin = originOf(home.url) ?? origin;
  if (landedElsewhere(origin, home.url)) {
    warnings.push(
      `the homepage redirected to ${home.url}: a redirect to another path or domain can depend on ` +
        'the location of the scanner, so a scan from another location can read another page',
    );
  }
  const homeDocument = HtmlDocument.parse(home.ok ? home.body : '');
  if (home.ok && home.truncated) {
    warnings.push('the homepage was larger than the response cap and was read only in part');
  }

  // One fan-out. Interior pages depend only on the homepage's links, so they
  // go out alongside the well-known documents rather than in a second wave
  // after them; two waves cost a whole round of latency on every scan.
  const [resources, fixedPages, uaProbes, sampled] = await Promise.all([
    fetchWellKnownResources(http, finalOrigin, caps),
    fetchFixedPages(http, { origin, finalOrigin, finalUrl: home.url }, caps),
    options.uaProbes
      ? fetchUaProbes(http, origin, Math.min(caps.html, UA_PROBE_BYTES))
      : Promise.resolve(null),
    sampleInteriorPages(http, {
      document: homeDocument,
      origin,
      finalUrl: home.url,
      limit: options.interiorPageLimit,
      maxBytes: caps.html,
    }),
  ]);
  const readable = sampled.filter((page) => !wasNeverFetched(page.response));

  // Validation runs a JSON-schema validator over a stranger's document, so it
  // is bounded like a request is; a document that takes longer than one is
  // reported as unparseable rather than allowed to hold the scan.
  const openapi = await boundedOpenApi(http, resources, options.timeoutMs, warnings);

  return {
    origin,
    finalOrigin,
    home,
    homeDocument,
    resources,
    fixedPages,
    uaProbes,
    sampled,
    readable,
    openapi,
    warnings,
    mcpReport: null,
    probes: freshProbes(),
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
  const document =
    page.response === originContext.home ? originContext.homeDocument : HtmlDocument.parse(html);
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
    home: page.response,
    robots: fixedPages.robots,
    notFound: fixedPages.notFound,
    typedNotFound: fixedPages.typedNotFound,
    markdown: fixedPages.markdown,
    sitemap,
    about: fixedPages.about,
    contact: fixedPages.contact,
    privacy: fixedPages.privacy,
    resources,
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
  return context;
}

/** The whole scan context for an origin's homepage: the origin half plus the page half. */
export async function buildContext(
  http: HttpClient,
  origin: string,
  options: ResolvedReadinessOptions,
): Promise<ScanContext | UnreachedOrigin> {
  const originContext = await buildOriginContext(http, origin, options);
  if ('reached' in originContext) return originContext;
  return buildPageContext(
    http,
    originContext,
    { url: origin, response: originContext.home },
    options,
  );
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

interface FixedPages {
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

async function fetchFixedPages(
  http: HttpClient,
  { origin, finalOrigin, finalUrl }: Landing,
  caps: Readonly<Record<DocumentKind, number>>,
): Promise<FixedPages> {
  const probePath = `/honeyguide-probe-${Date.now().toString(36)}`;
  // A crawler that follows the homepage redirect reads the files on that host,
  // so every request here goes to `finalOrigin`. The trust pages are the one
  // exception: after a redirect to another site, the typed host can still hold
  // them (`www.spotify.com/privacy`, when the homepage lands on the web player).
  const movedSite = !isSameSite(origin, finalOrigin);
  const trustPage = async (path: string, variant: string): Promise<HttpResponse> => {
    const landed = await firstAnswering(
      http,
      [`${finalOrigin}${path}`, `${finalOrigin}${variant}`],
      caps.html,
    );
    if (landed.ok || !movedSite) return landed;
    const kept = await firstAnswering(http, [`${origin}${path}`, `${origin}${variant}`], caps.html);
    // A redirect away from the typed host is not a page of the typed host.
    return kept.ok && isSameSite(origin, kept.url) ? kept : landed;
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
    trustPage('/about', '/about-us'),
    trustPage('/contact', '/contact-us'),
    trustPage('/privacy', '/privacy-policy'),
  ]);

  // The typed host has its own page for a missing path, so a trust page from
  // that host needs that page as the reference. One request, and only then.
  const fromTypedHost = [about, contact, privacy].some(
    (page) => movedSite && page.ok && isSameSite(origin, page.url),
  );
  const typedNotFound = fromTypedHost
    ? await http.get(`${origin}${probePath}`, { maxBytes: caps.html })
    : notFound;

  return { robots, notFound, typedNotFound, markdown, sitemap, about, contact, privacy };
}

/**
 * The first of these paths that answers, trying the next only when one fails.
 *
 * The variants used to be fetched in parallel with their primaries and the
 * first success kept. The result is identical -- the first that answers, else
 * the primary -- and three requests fewer on every site whose `/about`,
 * `/contact` and `/privacy` exist, which is most of them.
 */
async function firstAnswering(
  http: HttpClient,
  urls: readonly [string, ...string[]],
  maxBytes: number,
): Promise<HttpResponse> {
  const primary = await http.get(urls[0], { maxBytes });
  if (primary.ok) return primary;
  for (const url of urls.slice(1)) {
    const variant = await http.get(url, { maxBytes });
    if (variant.ok) return variant;
  }
  return primary;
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
  readonly maxBytes: number;
}

async function sampleInteriorPages(
  http: HttpClient,
  sample: InteriorSample,
): Promise<InteriorPage[]> {
  const urls = sampleInternalLinks(sample.document, sample.origin, sample.finalUrl, sample.limit);
  return Promise.all(
    urls.map(async (url) => {
      const response = await http.get(url, { maxBytes: sample.maxBytes });
      return { url, response, document: HtmlDocument.parse(response.ok ? response.body : '') };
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
export function sampleInternalLinks(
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
 * that the redirect passed. That mark needs no list of vendors, and a redirect
 * to a new domain or to a product host does not have it.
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

function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

async function boundedOpenApi(
  http: HttpClient,
  resources: ResourceMap,
  timeoutMs: number,
  warnings: string[],
): Promise<OpenApiSummary | null> {
  for (const response of [resources.openapi, resources.openapiWellKnown]) {
    try {
      const parsed = await http.budget.race(parseOpenApi(response), 'OpenAPI parse', timeoutMs);
      if (parsed !== null) return parsed;
    } catch (error) {
      warnings.push(`the OpenAPI document could not be parsed in time: ${errorMessage(error)}`);
    }
  }
  return null;
}
