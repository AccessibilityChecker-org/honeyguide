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
  type ResourceKey,
  type ResourceAccess,
  type OpenApiSummary,
  type ResourceMap,
  type ResolvedReadinessOptions,
  type ScanContext,
  type UaProbe,
} from './types.js';
import { firstOk, parseOpenApi, summarizeJsonLd } from './support.js';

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
 * The context for a target that never answered.
 *
 * Shaped like any other context so the caller's reachability check reads one
 * field rather than special-casing a second return type, but built without
 * issuing a single extra request.
 */
interface UnreachableInput {
  readonly http: HttpClient;
  readonly origin: string;
  readonly options: ResolvedReadinessOptions;
  readonly home: HttpResponse;
  readonly warnings: string[];
}

function unreachableContext(input: UnreachableInput): ScanContext {
  const { http, origin, options, home, warnings } = input;
  const empty = HtmlDocument.parse('');
  const resources = Object.fromEntries(
    (Object.keys(RESOURCE_PATHS) as ResourceKey[]).map((key) => [key, home]),
  ) as ResourceMap;

  return {
    origin,
    finalOrigin: origin,
    http,
    budget: http.budget,
    options,
    home,
    robots: home,
    notFound: home,
    markdown: home,
    sitemapHead: home,
    about: home,
    contact: home,
    privacy: home,
    resources,
    uaProbes: null,
    interiorPages: [],
    access: createResourceAccess(),
    document: empty,
    html: '',
    text: '',
    headings: [],
    jsonLd: {
      blocks: 0,
      types: new Set<string>(),
      invalid: 0,
      organization: null,
      hasDateModified: false,
    },
    openapi: null,
    mcpReport: null,
    pageProbe: null,
    warnings,
  };
}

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

export async function buildContext(
  http: HttpClient,
  origin: string,
  options: ResolvedReadinessOptions,
): Promise<ScanContext> {
  const warnings: string[] = [];
  const caps = capsFor(options);
  const home = await http.get(origin, { maxBytes: caps.html });

  // Stop here when the front door did not answer at all. Everything below is a
  // fan-out of some thirty requests whose results a caller will never see,
  // because the scan is about to be rejected as unreachable.
  if (home.status === 0) {
    return unreachableContext({ http, origin, options, home, warnings });
  }
  const finalOrigin = originOf(home.url) ?? origin;

  const access = createResourceAccess();
  const [fetchedResources, fetchedPages, uaProbes] = await Promise.all([
    fetchWellKnownResources(http, origin, caps),
    fetchFixedPages(http, origin, caps),
    options.uaProbes ? fetchUaProbes(http, origin, caps.html) : Promise.resolve(null),
  ]);
  const resources = fetchedResources;
  recordReadsOn(resources, resources, access);

  const html = home.ok ? home.body : '';
  const document = HtmlDocument.parse(html);
  if (home.truncated) {
    warnings.push('the homepage was larger than the response cap and was read only in part');
  }

  const sampled = await sampleInteriorPages(http, {
    document,
    origin,
    finalOrigin,
    limit: options.interiorPageLimit,
    maxBytes: caps.html,
  });
  const readable = sampled.filter((page) => !wasNeverFetched(page.response));

  // Validation runs a JSON-schema validator over a stranger's document, so it
  // is bounded like a request is; a document that takes longer than one is
  // reported as unparseable rather than allowed to hold the scan.
  const openapi = await boundedOpenApi(http, resources, options.timeoutMs, warnings);

  const context: ScanContext = {
    origin,
    finalOrigin,
    http,
    budget: http.budget,
    options,
    home,
    robots: fetchedPages.robots,
    notFound: fetchedPages.notFound,
    markdown: fetchedPages.markdown,
    sitemapHead: fetchedPages.sitemapHead,
    about: fetchedPages.about,
    contact: fetchedPages.contact,
    privacy: fetchedPages.privacy,
    resources,
    uaProbes,
    interiorPages: readable,
    access,
    document,
    html,
    text: document.text,
    headings: document.headings(),
    jsonLd: summarizeJsonLd(document),
    openapi,
    mcpReport: null,
    pageProbe: null,
    warnings,
  };

  // On the context itself, because a check reads `context.robots`, not the
  // object it was copied from.
  recordReadsOn(context, fetchedPages, access);

  // A page the budget refused carries no evidence about the site, so it must
  // not be graded. Dropping it silently was worse than grading it: the check
  // then reported "no same-origin interior links found on the homepage", a
  // positive claim about a site whose links the scan simply stopped following.
  // Recording the read instead makes it `na` and `unmeasured`, like every
  // other check starved of a request.
  recordGroupReads(context, access, { sampled, readable, uaProbes });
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

async function fetchFixedPages(
  http: HttpClient,
  origin: string,
  caps: Readonly<Record<DocumentKind, number>>,
): Promise<FixedPages> {
  const probePath = `/honeyguide-probe-${Date.now().toString(36)}`;
  const [
    robots,
    notFound,
    markdown,
    sitemapHead,
    about,
    aboutUs,
    contact,
    contactUs,
    privacy,
    privacyPolicy,
  ] = await Promise.all([
    http.get(`${origin}/robots.txt`, { maxBytes: caps.text }),
    http.get(`${origin}${probePath}`, { maxBytes: caps.html }),
    http.get(origin, { headers: { accept: 'text/markdown' }, maxBytes: caps.text }),
    probeSitemap(http, origin, caps.text),
    http.get(`${origin}/about`, { maxBytes: caps.html }),
    http.get(`${origin}/about-us`, { maxBytes: caps.html }),
    http.get(`${origin}/contact`, { maxBytes: caps.html }),
    http.get(`${origin}/contact-us`, { maxBytes: caps.html }),
    http.get(`${origin}/privacy`, { maxBytes: caps.html }),
    http.get(`${origin}/privacy-policy`, { maxBytes: caps.html }),
  ]);

  return {
    robots,
    notFound,
    markdown,
    sitemapHead,
    about: firstOk(about, aboutUs),
    contact: firstOk(contact, contactUs),
    privacy: firstOk(privacy, privacyPolicy),
  };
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
export function sampleInternalLinks(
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
