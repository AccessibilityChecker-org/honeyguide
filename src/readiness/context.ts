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
  type UaProbe,
} from './types.js';
import { apiDescriptionLinks } from './link-header.js';
import { classifyAccess, describeBlock } from './bot-protection.js';
import { OPENAPI_KEYS, openApiResponses, parseOpenApi, summarizeJsonLd } from './support.js';
import { PROBE_USER_AGENTS } from './bots.js';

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
  swagger: 'json',
  apiDocs: 'json',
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
  /** Whether `home` is the homepage, or a block in front of it. */
  readonly homeAccess: PageAccess;
  readonly homeDocument: HtmlDocument;
  readonly resources: ResourceMap;
  readonly linkedApiDescriptions: readonly HttpResponse[];
  readonly fixedPages: FixedPages;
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

/** Fetch the origin-level half of a scan. Never throws; an unreachable homepage is a `home` with a `failure`. */
export async function buildOriginContext(
  http: HttpClient,
  origin: string,
  options: ResolvedReadinessOptions,
): Promise<OriginContext> {
  const warnings: string[] = [];
  const caps = capsFor(options);
  const home = await http.get(origin, { maxBytes: caps.html });

  // Stop here when the front door did not answer at all, or stayed rate
  // limited. Everything below is a fan-out of some forty requests whose results
  // a caller will never see, because the scan is about to be rejected.
  if (home.failure !== null) return unreachableOrigin(origin, home, warnings);

  const rateLimitedBefore = http.rateLimited;
  const finalOrigin = originOf(home.url) ?? origin;
  const homeDocument = HtmlDocument.parse(home.ok ? home.body : '');

  // A block page says nothing about the other paths, and forty more requests
  // to a site that refused the first one would only confirm the refusal.
  const homeAccess = classifyAccess(home, homeDocument.text.length);
  if (homeAccess.access !== 'ok') {
    const message = `not requested: the homepage answered the scanner with ${describeBlock(homeAccess)}`;
    const unfetched: HttpResponse = {
      ...home,
      status: 0,
      ok: false,
      body: '',
      failure: { kind: 'circuit-open', message },
    };
    return unreachableOrigin(origin, home, warnings, { homeAccess, unfetched });
  }
  if (home.ok && home.truncated) {
    warnings.push('the homepage was larger than the response cap and was read only in part');
  }

  // One fan-out. Interior pages depend only on the homepage's links, so they
  // go out alongside the well-known documents rather than in a second wave
  // after them; two waves cost a whole round of latency on every scan.
  const [resources, linkedApiDescriptions, fixedPages, uaProbes, sampled] = await Promise.all([
    fetchWellKnownResources(http, origin, caps),
    fetchLinkedApiDescriptions(http, home, [origin, finalOrigin], caps.json),
    fetchFixedPages(http, origin, caps),
    options.uaProbes
      ? fetchUaProbes(http, origin, Math.min(caps.html, UA_PROBE_BYTES))
      : Promise.resolve(null),
    sampleInteriorPages(http, {
      document: homeDocument,
      origin,
      finalOrigin,
      limit: options.interiorPageLimit,
      maxBytes: caps.html,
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
    homeAccess,
    homeDocument,
    resources,
    linkedApiDescriptions,
    fixedPages,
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

/**
 * An origin whose homepage gave nothing to build on: no answer, or a block.
 *
 * `unfetched` stands in for each request that the scan did not make.
 */
function unreachableOrigin(
  origin: string,
  home: HttpResponse,
  warnings: string[],
  block?: { homeAccess: PageAccess; unfetched: HttpResponse },
): OriginContext {
  const unfetched = block?.unfetched ?? home;
  const resources = Object.fromEntries(
    (Object.keys(RESOURCE_PATHS) as ResourceKey[]).map((key) => [key, unfetched]),
  ) as ResourceMap;
  return {
    origin,
    finalOrigin: origin,
    home,
    homeAccess: block?.homeAccess ?? { access: 'ok', status: home.status, vendor: null },
    homeDocument: HtmlDocument.parse(''),
    resources,
    linkedApiDescriptions: [],
    fixedPages: {
      robots: unfetched,
      notFound: unfetched,
      markdown: unfetched,
      sitemapHead: unfetched,
      about: unfetched,
      contact: unfetched,
      privacy: unfetched,
    },
    uaProbes: null,
    sampled: [],
    readable: [],
    openapi: null,
    warnings,
    rateLimited: 0,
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
  const html = page.response.ok ? page.response.body : '';
  const document =
    page.response === originContext.home ? originContext.homeDocument : HtmlDocument.parse(html);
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
    home: page.response,
    pageAccess,
    robots: fixedPages.robots,
    notFound: fixedPages.notFound,
    markdown: fixedPages.markdown,
    sitemapHead: fixedPages.sitemapHead,
    about: fixedPages.about,
    contact: fixedPages.contact,
    privacy: fixedPages.privacy,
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
  recordReadsOn(context, fixedPages, access);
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

async function fetchFixedPages(
  http: HttpClient,
  origin: string,
  caps: Readonly<Record<DocumentKind, number>>,
): Promise<FixedPages> {
  const probePath = `/honeyguide-probe-${Date.now().toString(36)}`;
  const [robots, notFound, markdown, sitemapHead, about, contact, privacy] = await Promise.all([
    http.get(`${origin}/robots.txt`, { maxBytes: caps.text }),
    http.get(`${origin}${probePath}`, { maxBytes: caps.html }),
    http.get(origin, { headers: { accept: 'text/markdown' }, maxBytes: caps.text }),
    probeSitemap(http, origin, caps.text),
    firstAnswering(http, [`${origin}/about`, `${origin}/about-us`], caps.html),
    firstAnswering(http, [`${origin}/contact`, `${origin}/contact-us`], caps.html),
    firstAnswering(http, [`${origin}/privacy`, `${origin}/privacy-policy`], caps.html),
  ]);

  return { robots, notFound, markdown, sitemapHead, about, contact, privacy };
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
  readonly finalOrigin: string;
  readonly limit: number;
  readonly maxBytes: number;
}

async function sampleInteriorPages(
  http: HttpClient,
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
 * has links pointing at where it landed.
 */
function sampleInternalLinks(
  document: HtmlDocument,
  origin: string,
  finalOrigin: string,
  limit: number,
): string[] {
  const seenPaths = new Set<string>();
  const bySegment = new Map<string, string[]>();

  for (const link of document.links()) {
    const candidate = internalPath(link.href, origin, finalOrigin);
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
  finalOrigin: string,
): { url: string; path: string } | null {
  if (href.startsWith('#') || NON_HTTP_SCHEME.test(href)) return null;
  if (NON_CONTENT_EXTENSION.test(href)) return null;
  let url: URL;
  try {
    url = new URL(href, `${finalOrigin}/`);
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

async function boundedOpenApi(
  http: HttpClient,
  candidates: readonly HttpResponse[],
  timeoutMs: number,
  warnings: string[],
): Promise<OpenApiSummary | null> {
  for (const response of candidates) {
    try {
      const parsed = await http.budget.race(parseOpenApi(response), 'OpenAPI parse', timeoutMs);
      if (parsed !== null) return parsed;
    } catch (error) {
      warnings.push(`the OpenAPI document could not be parsed in time: ${errorMessage(error)}`);
    }
  }
  return null;
}
