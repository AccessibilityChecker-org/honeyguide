/** The checks of the documents and markup that a site publishes for machines. */

import type { HttpResponse } from '../../net/http-client.js';
import { defineChecks } from '../types.js';
import type { CheckResult, ScanContext, TrustPageKind } from '../types.js';
import { describeStatus, hasMeaningfulValue, looksLikeText, pageDocument } from '../support.js';
import { carriesNoEvidence } from '../../net/http-client.js';
import { isRecord } from '../../validate.js';

function byteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

/**
 * A freshness value must parse and be a plausible date: a template can write `dateModified:
 * "0000"`. A date before the web, or more than one year ahead, does not count.
 */
function isDateLike(value: string | undefined): boolean {
  if (value === undefined) return false;
  const trimmed = value.trim();
  if (trimmed === '' || !/\d{4}/.test(trimmed)) return false;
  const parsed = Date.parse(normaliseDate(trimmed));
  if (Number.isNaN(parsed)) return false;
  const year = new Date(parsed).getUTCFullYear();
  return year >= 1995 && year <= new Date().getUTCFullYear() + 1;
}

/** HTML allows a year or a year and month alone, which `Date.parse` rejects. */
function normaliseDate(value: string): string {
  if (/^\d{4}$/.test(value)) return `${value}-01-01`;
  if (/^\d{4}-\d{2}$/.test(value)) return `${value}-01`;
  return value;
}

const HIGH_VALUE_TYPES =
  /^(?:Product|Offer|AggregateOffer|FAQPage|Article|NewsArticle|BlogPosting|BreadcrumbList|HowTo|Event|Recipe|SoftwareApplication|Service)$/i;
const ORGANIZATION_OR_SITE = /^(?:Organization|OnlineStore|Corporation|LocalBusiness|WebSite)$/i;

const LLMS_PLACEHOLDER_CHARS = 100;
const LLMS_MAX_CHARS = 30_000;
const LLMS_LINKS_PROBED = 3;
const CONTEXT_BUDGET_CHARS = 100_000;
/** A link probe needs only sufficient bytes to tell content from an error page. */
const PROBE_CAP = 256 * 1024;

function probeCap(context: ScanContext): number {
  return Math.min(PROBE_CAP, context.options.maxResponseBytes);
}

function llmsTxt(context: ScanContext): CheckResult {
  const { llms, llmsFull } = context.resources;
  if (llms.ok && looksLikeText(llms)) {
    const trimmed = llms.body.trim();
    if (trimmed.length < LLMS_PLACEHOLDER_CHARS) {
      return {
        status: 'partial',
        evidence: `llms.txt present but only ${trimmed.length} chars: a placeholder earns no trust`,
      };
    }
    return { status: 'pass', evidence: `llms.txt present (${byteLength(llms.body)} bytes)` };
  }
  if (llmsFull.ok && looksLikeText(llmsFull)) {
    return { status: 'partial', evidence: 'llms-full.txt present but no llms.txt index' };
  }
  // Not "HTTP 200": a single-page app can answer /llms.txt with its HTML shell.
  if (llms.ok) {
    return {
      status: 'fail',
      evidence: 'llms.txt returned HTML, not text: no llms.txt is published',
    };
  }
  return { status: 'fail', evidence: `no llms.txt (${describeStatus(llms)})` };
}

async function llmsQuality(context: ScanContext): Promise<CheckResult> {
  const { llms } = context.resources;
  if (!(llms.ok && looksLikeText(llms))) {
    return { status: 'na', evidence: 'no llms.txt: check not applicable' };
  }

  const links = markdownLinks(llms.body);
  const problems = formatProblems(llms.body, links);
  const sameOrigin = links
    .filter((href) => isSameOrigin(href, context.origin) || isSameOrigin(href, context.finalOrigin))
    .slice(0, LLMS_LINKS_PROBED);
  const unreadable = await probeLinks(context, sameOrigin);
  if (unreadable.length > 0) {
    problems.push(
      `${unreadable.length}/${sameOrigin.length} probed links do not lead to readable content`,
    );
  }

  if (problems.length === 0) {
    const probed = sameOrigin.length === 0 ? '' : `, ${sameOrigin.length} probed links resolve`;
    return { status: 'pass', evidence: `well-formatted index: ${links.length} links${probed}` };
  }
  // The generic heading is about a file that is too large, so a broken link gets its own heading.
  const heading = llmsProblem(problems, unreadable.length > 0);
  return {
    status: problems.length <= 1 ? 'partial' : 'fail',
    evidence: problems.join('; '),
    ...(heading === undefined ? {} : { problem: heading }),
  };
}

function llmsProblem(problems: readonly string[], hasDeadLinks: boolean): string | undefined {
  if (hasDeadLinks && problems.length === 1) {
    return 'Links in llms.txt do not lead to readable content';
  }
  if (problems.length === 1 && problems[0]?.startsWith('does not start with')) {
    return 'llms.txt does not open with a heading, so it does not read as an index';
  }
  if (problems.length === 1 && problems[0]?.includes('unbalanced code fences')) {
    return 'An unclosed code fence in llms.txt hides everything after it';
  }
  return undefined;
}

/** The same origin, not the same prefix: `https://example.com.evil.test/a`. */
function isSameOrigin(href: string, origin: string): boolean {
  try {
    return new URL(href).origin === origin;
  } catch {
    return false;
  }
}

/** The absolute URLs in markdown links. Sliced: a greedy `[^)\s]+` backtracks from each `](`. */
function markdownLinks(body: string): string[] {
  const links: string[] = [];
  let at = 0;
  for (;;) {
    at = body.indexOf('](', at);
    if (at === -1) return links;
    const close = body.indexOf(')', at + 2);
    if (close === -1) return links;
    const target = body.slice(at + 2, close);
    if (/^https?:\/\//i.test(target) && !/[\s)]/.test(target)) links.push(target);
    at = close + 1;
  }
}

/** The number of code fence lines. Line by line: `/^\s*(?:```|~~~)/gm` is quadratic. */
function countCodeFences(body: string): number {
  let fences = 0;
  for (const line of body.split('\n')) {
    if (/^[ \t]*(?:```|~~~)/.test(line)) fences += 1;
  }
  return fences;
}

function formatProblems(body: string, links: readonly string[]): string[] {
  const problems: string[] = [];
  if (!/^\s*#/.test(body)) problems.push('does not start with a markdown heading');
  if (links.length === 0) problems.push('no markdown links, not a navigation index');
  if (body.length > LLMS_MAX_CHARS) {
    problems.push(`${body.length} chars (>30K: move detail to llms-full.txt)`);
  }
  if (countCodeFences(body) % 2 !== 0) {
    problems.push('unbalanced code fences: parsers lose everything after the open fence');
  }
  return problems;
}

/** The rendered text that a linked page needs before an agent without rendering can use it. */
const LINKED_PAGE_MIN_CHARS = 200;

/**
 * Probe the linked documents and report those that an agent cannot read. A 200 with a JavaScript
 * shell is not the linked content. The probes run in parallel: the HTTP gate limits the requests
 * in flight.
 */
async function probeLinks(context: ScanContext, links: readonly string[]): Promise<string[]> {
  const outcomes = await Promise.all(
    links.map(async (href) => {
      // The memo is on the origin, so a second page scan does not probe the links of llms.txt
      // again.
      const memo = context.originProbes.links;
      let pending = memo.get(href);
      if (pending === undefined) {
        pending = context.http.get(href, { maxBytes: probeCap(context) });
        memo.set(href, pending);
      }
      const probe = await pending;
      // A probe that the budget of an earlier scan refused is not evidence here.
      if (carriesNoEvidence(probe.failure)) context.access.note(probe.failure?.message);
      if (!probe.ok || probe.body === '') return href;
      const readable = pageDocument(probe).text.length >= LINKED_PAGE_MIN_CHARS;
      return readable ? null : href;
    }),
  );
  return outcomes.filter((href): href is string => href !== null);
}

function agentsMd(context: ScanContext): CheckResult {
  const { agentsMd: response } = context.resources;
  if (response.ok && looksLikeText(response)) {
    return {
      status: 'pass',
      evidence: `AGENTS.md present (${byteLength(response.body)} bytes)`,
    };
  }
  if (response.ok) {
    return {
      status: 'fail',
      evidence: 'AGENTS.md returned HTML, not text: no AGENTS.md is published',
    };
  }
  return { status: 'fail', evidence: `no AGENTS.md (${describeStatus(response)})` };
}

/**
 * Does `Vary` list the `Accept` field itself? A substring test also matches `Accept-Encoding`.
 *
 * @see https://www.rfc-editor.org/rfc/rfc9110.html#section-12.5.5
 */
function variesOnAccept(varyHeader: string): boolean {
  return varyHeader
    .split(',')
    .map((field) => field.trim().toLowerCase())
    .some((field) => field === 'accept' || field === '*');
}

function markdownNegotiation(context: ScanContext): CheckResult {
  const response = context.markdown;
  const contentType = response.headers.text('content-type');

  if (!response.ok) {
    return {
      status: 'fail',
      evidence: `Accept: text/markdown returned ${describeStatus(response)}`,
    };
  }
  if (!/text\/(?:markdown|plain)/.test(contentType)) {
    const observed = contentType === '' ? `HTTP ${response.status}` : contentType;
    return { status: 'fail', evidence: `Accept: text/markdown returned ${observed}` };
  }
  if (variesOnAccept(response.headers.text('vary'))) {
    return { status: 'pass', evidence: `serves ${contentType} with Vary: Accept` };
  }
  // The site serves Markdown here, so the generic heading ("agents get HTML") would be wrong.
  return {
    status: 'partial',
    evidence: `serves ${contentType} but Vary does not list Accept. CDNs may cache the wrong variant`,
    problem:
      'Markdown is served, but without Vary: Accept a cache can hand agents the HTML variant',
  };
}

function jsonLd(context: ScanContext): CheckResult {
  const { blocks, types, invalid } = context.jsonLd;
  if (blocks === 0) return { status: 'fail', evidence: 'no JSON-LD on homepage HTML' };

  const listed = [...types];
  const hasIdentityType = listed.some((type) => ORGANIZATION_OR_SITE.test(type));
  if (hasIdentityType && invalid === 0) {
    return {
      status: 'pass',
      evidence: `${blocks} JSON-LD block(s); types: ${listed.slice(0, 6).join(', ')}`,
    };
  }
  const unparseable = invalid === 0 ? '' : ` (${invalid} unparseable)`;
  const missingType = hasIdentityType ? '' : 'no Organization/WebSite type; ';
  const typeList = listed.slice(0, 5).join(', ') || 'none';
  return {
    status: 'partial',
    evidence: `${blocks} block(s)${unparseable}; ${missingType}types: ${typeList}`,
  };
}

function highValueSchema(context: ScanContext): CheckResult {
  const hits = [...context.jsonLd.types].filter((type) => HIGH_VALUE_TYPES.test(type));
  if (hits.length > 0) {
    return { status: 'pass', evidence: `high-value types: ${hits.slice(0, 5).join(', ')}` };
  }
  if (context.jsonLd.blocks > 0) {
    return { status: 'fail', evidence: 'JSON-LD present but no high-value entity types' };
  }
  return { status: 'fail', evidence: 'no JSON-LD on homepage' };
}

/** A string, or the language-tagged form of JSON-LD: `{ "@value": "Acme", "@language": "en" }`. */
const isText = (value: unknown): boolean =>
  typeof value === 'string' || (isRecord(value) && typeof value['@value'] === 'string');

/**
 * The type that schema.org expects for each Organization property. In JSON-LD each property value
 * is a set, so an array of valid values is valid.
 */
const ORGANIZATION_FIELD_TYPES: Readonly<Record<string, readonly ((value: unknown) => boolean)[]>> =
  {
    name: [isText],
    url: [isText],
    logo: [isText, isRecord],
    sameAs: [isText],
    contactPoint: [isRecord],
    address: [isText, isRecord],
  };

function organizationFieldIsTyped(key: string, value: unknown): boolean {
  const accepted = ORGANIZATION_FIELD_TYPES[key];
  if (accepted === undefined) return true;
  const acceptsOne = (entry: unknown): boolean => accepted.some((accepts) => accepts(entry));
  return Array.isArray(value) ? value.length > 0 && value.every(acceptsOne) : acceptsOne(value);
}

function organizationSchema(context: ScanContext): CheckResult {
  const organization = context.jsonLd.organization;
  if (organization === null) {
    return { status: 'fail', evidence: 'no Organization JSON-LD node found' };
  }
  // `contactPoint: {}` is present but empty, and `name: 42` has the wrong type.
  const has = (key: string): boolean =>
    hasMeaningfulValue(organization[key]) && organizationFieldIsTyped(key, organization[key]);
  const present = ['name', 'contactPoint', 'address', 'sameAs', 'logo', 'url'].filter(has);
  const missing = ['name', 'contactPoint', 'address', 'sameAs'].filter((key) => !has(key));

  if (missing.length === 0) {
    return { status: 'pass', evidence: `Organization schema complete (${present.join(', ')})` };
  }
  if (present.length >= 2) {
    return { status: 'partial', evidence: `Organization present, missing: ${missing.join(', ')}` };
  }
  return { status: 'partial', evidence: `bare Organization node: missing ${missing.join(', ')}` };
}

function trustPages(context: ScanContext): CheckResult {
  // A read of a response that the scan did not send marks the check unmeasured, so the check reads
  // all the responses that it uses.
  const { notFound } = context;
  const pages: readonly (readonly [TrustPageKind, HttpResponse])[] = [
    ['about', context.about],
    ['contact', context.contact],
    ['privacy', context.privacy],
  ];

  const good = pages.filter(([name]) => context.trustPagesVerified[name]).map(([name]) => name);
  const missing = pages.map(([name]) => name).filter((name) => !good.includes(name));

  if (good.length === 3) {
    return { status: 'pass', evidence: 'about, contact, privacy all present with real content' };
  }
  if (good.length >= 1) {
    return {
      status: 'partial',
      evidence: `${good.join(', ')} verified: missing: ${missing.join(', ')}`,
    };
  }
  const fallbackNote = notFound.ok ? ' (the site answers unknown paths with a generic page)' : '';
  return {
    status: 'fail',
    evidence: `no about/contact/privacy pages with distinct content found${fallbackNote}`,
  };
}

function contentFreshness(context: ScanContext): CheckResult {
  const { document } = context;
  const modifiedMeta =
    document.metaByProperty('article:modified_time') ?? document.metaByProperty('og:updated_time');
  // A header or meta tag with an empty or invalid value is not a freshness signal.
  const signals = [
    isDateLike(context.page.headers.text('last-modified')) ? 'Last-Modified header' : null,
    isDateLike(modifiedMeta) ? 'modified-time meta' : null,
    context.jsonLd.hasDateModified ? 'dateModified in JSON-LD' : null,
    document.elements('time').some((element) => isDateLike(element.attr('datetime')))
      ? '<time datetime>'
      : null,
  ].filter((signal): signal is string => signal !== null);

  if (signals.length > 0) return { status: 'pass', evidence: signals.join(', ') };
  return { status: 'fail', evidence: 'no machine-readable freshness signal on homepage' };
}

/** The size of a page in tokens, at four characters for each token. */
function approximateTokens(chars: number): string {
  const tokens = Math.round(chars / 4);
  return tokens < 1000 ? `${tokens}` : `${Math.round(tokens / 100) / 10}K`;
}

function contextBudget(context: ScanContext): CheckResult {
  const lengths = [
    context.text.length,
    ...context.interiorPages
      .filter((page) => page.response.ok)
      .map((page) => page.document.text.length),
  ].filter((length) => length > 0);

  if (lengths.length === 0) {
    return { status: 'na', evidence: 'no extractable text: see server-rendered-content' };
  }
  const largest = Math.max(...lengths);
  const size = approximateTokens(largest);
  if (largest <= CONTEXT_BUDGET_CHARS) {
    return {
      status: 'pass',
      evidence: `${lengths.length} page(s) measured, all readable in one pass (largest ≈ ${size} tokens)`,
    };
  }
  return {
    status: 'partial',
    evidence: `largest measured page ≈ ${size} tokens, past what fits in one model pass`,
  };
}

export const machineContentChecks = defineChecks([
  {
    id: 'llms-txt',
    name: 'llms.txt guide',
    category: 'machine-content',
    bucket: 'extended',
    weight: 3,
    audiences: ['ai_search_visibility'],
    remediation:
      'Publish /llms.txt: a short Markdown map of what your site offers and where, written for LLMs.',
    run: llmsTxt,
  },
  {
    id: 'llms-quality',
    name: 'llms.txt quality',
    category: 'machine-content',
    bucket: 'extended',
    weight: 2,
    audiences: ['ai_search_visibility'],
    probesOrigin: true,
    remediation:
      'Treat llms.txt like a table of contents: heading at the top, links out to the pages that matter, nothing bloated. Close every code fence, and test the links; a link that returns your app shell is a dead end for a machine reader.',
    run: llmsQuality,
  },
  {
    id: 'agents-md',
    name: 'AGENTS.md guide',
    category: 'machine-content',
    bucket: 'extended',
    weight: 2,
    audiences: [],
    remediation:
      'Publish /AGENTS.md with instructions for agents operating your site: what they may do, when to use you, rate expectations, key entry points.',
    run: agentsMd,
  },
  {
    id: 'markdown-negotiation',
    name: 'Markdown content negotiation',
    category: 'machine-content',
    bucket: 'extended',
    weight: 2,
    audiences: ['ai_search_visibility'],
    remediation:
      'Answer `Accept: text/markdown` with a Markdown rendition (and `Vary: Accept`). Serving agents Markdown instead of HTML cuts their token cost roughly tenfold.',
    run: markdownNegotiation,
  },
  {
    id: 'json-ld',
    name: 'JSON-LD structured data',
    category: 'machine-content',
    bucket: 'extended',
    weight: 3,
    audiences: ['ai_search_visibility'],
    remediation:
      'Add JSON-LD with Organization and WebSite schema to every page (and Product/Article/FAQ types where relevant). It is the highest-leverage machine-readable signal for AI search.',
    run: jsonLd,
  },
  {
    id: 'high-value-schema',
    name: 'High-value schema types',
    category: 'machine-content',
    bucket: 'extended',
    weight: 2,
    audiences: ['ai_search_visibility'],
    remediation:
      'Mark up your core entities: Product plus Offer for stores, Article and Author for content, FAQPage for support, BreadcrumbList for navigation.',
    run: highValueSchema,
  },
  {
    id: 'org-schema-completeness',
    name: 'Organization schema completeness',
    category: 'machine-content',
    bucket: 'extended',
    weight: 2,
    audiences: ['ai_search_visibility'],
    remediation:
      'Fill out the Organization node: who you are, how to reach you (contactPoint), where you are (address), and where else you exist (sameAs). Sparse Organization markup gives AI nothing to anchor your identity to.',
    run: organizationSchema,
  },
  {
    id: 'trust-pages',
    name: 'Trust anchor pages',
    category: 'machine-content',
    bucket: 'extended',
    weight: 2,
    audiences: [],
    remediation:
      'Publish about, contact and privacy pages with substance, not stubs, and link to them from the homepage. A machine follows those links, or tries /about, /contact and /privacy, when it decides whether a business is real.',
    run: trustPages,
  },
  {
    id: 'content-freshness',
    name: 'Content freshness signals',
    category: 'machine-content',
    bucket: 'extended',
    weight: 1,
    audiences: ['ai_search_visibility'],
    remediation:
      'Expose when content changed: a Last-Modified header, article:modified_time or og:updated_time meta, or dateModified in JSON-LD. Agents rank stale-looking sources down.',
    run: contentFreshness,
  },
  {
    id: 'context-budget',
    name: 'Pages are readable in one pass',
    category: 'machine-content',
    bucket: 'extended',
    weight: 1,
    audiences: ['browser_agent_usability'],
    remediation:
      'This page is too long for a model to read in one pass. Break giant reference pages into smaller linked documents; anything past roughly 100K characters of text gets cut off before a model sees the end.',
    run: contextBudget,
  },
]);
