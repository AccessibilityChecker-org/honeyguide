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

import { HtmlDocument } from '../html/document.js';
import type { HttpClient, HttpResponse } from '../net/http-client.js';
import {
  RESOURCE_PATHS,
  type InteriorPage,
  type ResourceKey,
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

export async function buildContext(
  http: HttpClient,
  origin: string,
  options: ResolvedReadinessOptions,
): Promise<ScanContext> {
  const warnings: string[] = [];
  const caps = capsFor(options);
  const home = await http.get(origin, { maxBytes: caps.html });
  const finalOrigin = originOf(home.url) ?? origin;

  const [resources, fixedPages, uaProbes] = await Promise.all([
    fetchWellKnownResources(http, origin, caps),
    fetchFixedPages(http, origin, caps),
    options.uaProbes ? fetchUaProbes(http, origin, caps.html) : Promise.resolve(null),
  ]);

  const html = home.ok ? home.body : '';
  const document = HtmlDocument.parse(html);
  if (home.truncated) {
    warnings.push('the homepage was larger than the response cap and was read only in part');
  }

  const interiorPages = await sampleInteriorPages(http, {
    document,
    origin,
    finalOrigin,
    limit: options.interiorPageLimit,
    maxBytes: caps.html,
  });

  return {
    origin,
    finalOrigin,
    http,
    budget: http.budget,
    options,
    home,
    robots: fixedPages.robots,
    notFound: fixedPages.notFound,
    markdown: fixedPages.markdown,
    sitemapHead: fixedPages.sitemapHead,
    about: fixedPages.about,
    contact: fixedPages.contact,
    privacy: fixedPages.privacy,
    resources,
    uaProbes,
    interiorPages,
    document,
    html,
    text: document.text,
    headings: document.headings(),
    jsonLd: summarizeJsonLd(document),
    openapi: parseOpenApi(resources.openapi) ?? parseOpenApi(resources.openapiWellKnown),
    mcpReport: null,
    pageProbe: null,
    warnings,
  };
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
    http.head(`${origin}/sitemap.xml`),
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
  return { url: url.origin + path, path };
}

function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}
