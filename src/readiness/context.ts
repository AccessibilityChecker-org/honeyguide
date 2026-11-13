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
  type TrustPageKind,
  type UaProbe,
} from './types.js';
import {
  TRUST_PAGE_MIN_CHARS,
  normalisedText,
  okDocument,
  parseOpenApi,
  summarizeJsonLd,
} from './support.js';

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
  readonly resources: ResourceMap;
  readonly fixedPages: FixedPages;
  readonly trustPagesVerified: ScanContext['trustPagesVerified'];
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

/** Fetch the origin-level half of a scan. Never throws; an unreachable homepage is a status-0 `home`. */
export async function buildOriginContext(
  http: HttpClient,
  origin: string,
  options: ResolvedReadinessOptions,
): Promise<OriginContext> {
  const warnings: string[] = [];
  const caps = capsFor(options);
  const home = await http.get(origin, { maxBytes: caps.html });

  // Stop here when the front door did not answer at all. Everything below is a
  // fan-out of some forty requests whose results a caller will never see,
  // because the scan is about to be rejected as unreachable.
  if (home.status === 0) return unreachableOrigin(origin, home, warnings);

  const finalOrigin = originOf(home.url) ?? origin;
  const homeDocument = okDocument(home);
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
  const [resources, { fixedPages, trustPagesVerified }, uaProbes, sampled] = await Promise.all([
    fetchWellKnownResources(http, origin, caps),
    fetchFixedPages(http, origin, caps, { getPage, homeLinks }),
    options.uaProbes
      ? fetchUaProbes(http, origin, Math.min(caps.html, UA_PROBE_BYTES))
      : Promise.resolve(null),
    sampleInteriorPages(getPage, {
      document: homeDocument,
      origin,
      finalOrigin,
      limit: options.interiorPageLimit,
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
    resources,
    fixedPages,
    trustPagesVerified,
    uaProbes,
    sampled,
    readable,
    openapi,
    warnings,
    mcpReport: null,
    probes: freshProbes(),
  };
}

function unreachableOrigin(origin: string, home: HttpResponse, warnings: string[]): OriginContext {
  const resources = Object.fromEntries(
    (Object.keys(RESOURCE_PATHS) as ResourceKey[]).map((key) => [key, home]),
  ) as ResourceMap;
  return {
    origin,
    finalOrigin: origin,
    home,
    resources,
    fixedPages: {
      robots: home,
      notFound: home,
      markdown: home,
      sitemapHead: home,
      about: home,
      contact: home,
      privacy: home,
    },
    trustPagesVerified: { about: false, contact: false, privacy: false },
    uaProbes: null,
    sampled: [],
    readable: [],
    openapi: null,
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
 * Assemble the context for one page on a scanned origin.
 *
 * This context holds raw responses and records no reads. A check reads a copy
 * from `contextForCheck`.
 */
export function buildPageContext(
  http: HttpClient,
  originContext: OriginContext,
  page: PageUnderTest,
  options: ResolvedReadinessOptions,
): ScanContext {
  const { fixedPages, readable, uaProbes } = originContext;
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
    markdown: fixedPages.markdown,
    sitemapHead: fixedPages.sitemapHead,
    about: fixedPages.about,
    contact: fixedPages.contact,
    privacy: fixedPages.privacy,
    trustPagesVerified: originContext.trustPagesVerified,
    resources: originContext.resources,
    uaProbes,
    interiorPages: readable,
    access: createResourceAccess(),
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
  return context;
}

/**
 * A copy of the page context for one check, with its own record of the reads
 * of unsent requests. Checks run at the same moment, and a shared record
 * cannot tell which check made a read.
 *
 * `page` must be the raw context from `buildPageContext`. A copy of a context
 * that already has the getters calls each getter one time and keeps plain
 * values, and then records nothing.
 */
export function contextForCheck(page: ScanContext, originContext: OriginContext): ScanContext {
  const access = createResourceAccess();
  const resources: ResourceMap = { ...originContext.resources };
  recordReadsOn(resources, resources, access);

  const { fixedPages, sampled, readable, uaProbes } = originContext;
  const context: ScanContext = { ...page, resources, access };
  // On the context itself, because a check reads `context.robots`, not the
  // object it was copied from.
  recordReadsOn(context, fixedPages, access);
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
): Promise<ScanContext> {
  const originContext = await buildOriginContext(http, origin, options);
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
  readonly markdown: HttpResponse;
  readonly sitemapHead: HttpResponse;
  readonly about: HttpResponse;
  readonly contact: HttpResponse;
  readonly privacy: HttpResponse;
}

/**
 * Is `/sitemap.xml` there? HEAD first, because a sitemap can be large.
 *
 * Plenty of frameworks generate the sitemap from a route handler and answer
 * HEAD with 405 or 404 while serving GET perfectly well, so a HEAD-only probe
 * reported a working sitemap as unreachable. The GET is capped and its body is
 * never read for content — only its status matters.
 */
async function probeSitemap(
  http: HttpClient,
  origin: string,
  maxBytes: number,
): Promise<HttpResponse> {
  const head = await http.head(`${origin}/sitemap.xml`);
  if (head.ok || head.failure !== null) return head;
  return http.get(`${origin}/sitemap.xml`, { maxBytes });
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
  origin: string,
  caps: Readonly<Record<DocumentKind, number>>,
  { getPage, homeLinks }: { readonly getPage: PageGetter; readonly homeLinks: HomeLinks },
): Promise<{ readonly fixedPages: FixedPages; readonly trustPagesVerified: TrustVerdicts }> {
  const probePath = `/honeyguide-probe-${Date.now().toString(36)}`;
  const trustPage = (kind: TrustPageKind): Promise<TrustLookup> =>
    firstRealPage(getPage, trustPageUrls(kind, origin, homeLinks), homeLinks.homeText);
  const [robots, notFound, markdown, sitemapHead, about, contact, privacy] = await Promise.all([
    http.get(`${origin}/robots.txt`, { maxBytes: caps.text }),
    http.get(`${origin}${probePath}`, { maxBytes: caps.html }),
    http.get(origin, { headers: { accept: 'text/markdown' }, maxBytes: caps.text }),
    probeSitemap(http, origin, caps.text),
    trustPage('about'),
    trustPage('contact'),
    trustPage('privacy'),
  ]);

  // A page that matches the soft-404 page is the site's fallback for any path.
  const notFoundText = notFound.ok ? normalisedText(notFound) : null;
  const verified = (lookup: TrustLookup): boolean =>
    lookup.real && normalisedText(lookup.response) !== notFoundText;
  return {
    fixedPages: {
      robots,
      notFound,
      markdown,
      sitemapHead,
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
  const rooted = paths.map((path) => `${origin}${path}`);
  // Only the primary path under the locale: each extra guess is one more
  // sequential request on a site that has no such page.
  const localized = locale === null ? [] : [`${homeLinks.finalOrigin}/${locale}${paths[0]}`];
  const first = linkedTrustPage(kind, origin, homeLinks, locale) ?? `${origin}${paths[0]}`;
  const rest = [...rooted, ...localized].filter((url) => url !== first);
  return [first, ...rest];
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
    const candidate = internalPath(link.href, homeLinks.homeUrl, origin, homeLinks.finalOrigin);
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
  readonly finalOrigin: string;
  readonly limit: number;
}

async function sampleInteriorPages(
  getPage: PageGetter,
  sample: InteriorSample,
): Promise<InteriorPage[]> {
  const urls = sampleInternalLinks(
    sample.document,
    sample.origin,
    sample.finalOrigin,
    sample.limit,
  );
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
 * has links pointing at where it landed.
 */
export function sampleInternalLinks(
  document: HtmlDocument,
  origin: string,
  finalOrigin: string,
  limit: number,
): string[] {
  const seenPaths = new Set<string>();
  const bySegment = new Map<string, string[]>();

  for (const link of document.links()) {
    const candidate = internalPath(link.href, `${finalOrigin}/`, origin, finalOrigin);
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
  base: string,
  origin: string,
  finalOrigin: string,
): { url: string; path: string } | null {
  if (href.startsWith('#') || NON_HTTP_SCHEME.test(href)) return null;
  if (NON_CONTENT_EXTENSION.test(href)) return null;
  let url: URL;
  try {
    url = new URL(href, base);
  } catch {
    return null;
  }
  if (url.origin !== origin && url.origin !== finalOrigin) return null;
  const path = url.pathname.replace(/\/+$/, '');
  if (path === '') return null;
  // De-duplicate on the path so the sample is not four variants of one page,
  // but FETCH what the site linked to. Dropping the query turned
  // `/product?sku=A1` into `/product`, which on a query-addressed CMS is a URL
  // the site never published: the resulting 404 was then reported as the
  // site's failure to render interior pages.
  return { url: url.origin + path + url.search, path };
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
