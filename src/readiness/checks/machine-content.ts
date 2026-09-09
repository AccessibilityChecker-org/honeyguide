/**
 * Machine-readable content checks: the documents and markup a site publishes
 * specifically so that machines can understand it.
 */

import { HtmlDocument } from '../../html/document.js';
import type { HttpResponse } from '../../net/http-client.js';
import type { CheckDefinition, CheckResult, ScanContext } from '../types.js';
import { looksLikeText } from '../support.js';

const HIGH_VALUE_TYPES =
  /^(?:Product|Offer|AggregateOffer|FAQPage|Article|NewsArticle|BlogPosting|BreadcrumbList|HowTo|Event|Recipe|SoftwareApplication|Service)$/i;
const ORGANIZATION_OR_SITE = /^(?:Organization|OnlineStore|Corporation|LocalBusiness|WebSite)$/i;

const LLMS_PLACEHOLDER_CHARS = 100;
const LLMS_MAX_CHARS = 30_000;
const LLMS_LINKS_PROBED = 3;
const TRUST_PAGE_MIN_CHARS = 500;
const CONTEXT_BUDGET_CHARS = 100_000;
/** Probing a link only needs enough to tell content from an error page. */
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
    return { status: 'pass', evidence: `llms.txt present (${llms.body.length} bytes)` };
  }
  if (llmsFull.ok && looksLikeText(llmsFull)) {
    return { status: 'partial', evidence: 'llms-full.txt present but no llms.txt index' };
  }
  return { status: 'fail', evidence: `HTTP ${llms.status}` };
}

async function llmsQuality(context: ScanContext): Promise<CheckResult> {
  const { llms } = context.resources;
  if (!(llms.ok && looksLikeText(llms))) {
    return { status: 'na', evidence: 'no llms.txt: check not applicable' };
  }

  const links = markdownLinks(llms.body);
  const problems = formatProblems(llms.body, links);
  const sameOrigin = links
    .filter((href) => href.startsWith(context.origin))
    .slice(0, LLMS_LINKS_PROBED);
  const dead = await countDeadLinks(context, sameOrigin);
  if (dead > 0) problems.push(`${dead}/${sameOrigin.length} probed links do not resolve`);

  if (problems.length === 0) {
    const probed = sameOrigin.length === 0 ? '' : `, ${sameOrigin.length} probed links resolve`;
    return { status: 'pass', evidence: `well-formatted index: ${links.length} links${probed}` };
  }
  return { status: problems.length <= 1 ? 'partial' : 'fail', evidence: problems.join('; ') };
}

function markdownLinks(body: string): string[] {
  return [...body.matchAll(/\]\((https?:\/\/[^)\s]+)\)/g)]
    .map((match) => match[1])
    .filter((href): href is string => href !== undefined);
}

/** Everything wrong with the document's shape, before any link is fetched. */
function formatProblems(body: string, links: readonly string[]): string[] {
  const problems: string[] = [];
  if (!/^\s*#/.test(body)) problems.push('does not start with a markdown heading');
  if (links.length === 0) problems.push('no markdown links, not a navigation index');
  if (body.length > LLMS_MAX_CHARS) {
    problems.push(`${body.length} chars (>30K: move detail to llms-full.txt)`);
  }
  const fences = body.match(/^\s*(?:```|~~~)/gm) ?? [];
  if (fences.length % 2 !== 0) {
    problems.push('unbalanced code fences: parsers lose everything after the open fence');
  }
  return problems;
}

async function countDeadLinks(context: ScanContext, links: readonly string[]): Promise<number> {
  let dead = 0;
  for (const href of links) {
    const probe = await context.http.get(href, { maxBytes: probeCap(context) });
    if (!probe.ok || probe.body === '') dead += 1;
  }
  return dead;
}

function agentsMd(context: ScanContext): CheckResult {
  const { agentsMd: response } = context.resources;
  if (response.ok && looksLikeText(response)) {
    return { status: 'pass', evidence: `AGENTS.md present (${response.body.length} bytes)` };
  }
  return { status: 'fail', evidence: `HTTP ${response.status}` };
}

function markdownNegotiation(context: ScanContext): CheckResult {
  const contentType = context.markdown.headers.text('content-type');
  if (!/text\/(?:markdown|plain)/.test(contentType)) {
    const observed = contentType === '' ? `HTTP ${context.markdown.status}` : contentType;
    return { status: 'fail', evidence: `Accept: text/markdown returned ${observed}` };
  }
  const varyAccept = /accept/i.test(context.markdown.headers.text('vary'));
  if (varyAccept) {
    return { status: 'pass', evidence: `serves ${contentType} with Vary: Accept` };
  }
  return {
    status: 'partial',
    evidence: `serves ${contentType} but Vary header lacks Accept. CDNs may cache the wrong variant`,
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

function organizationSchema(context: ScanContext): CheckResult {
  const organization = context.jsonLd.organization;
  if (organization === null) {
    return { status: 'fail', evidence: 'no Organization JSON-LD node found' };
  }
  const has = (key: string): boolean => organization[key] != null;
  const present = ['contactPoint', 'address', 'sameAs', 'logo', 'url'].filter(has);
  const missing = ['contactPoint', 'address', 'sameAs'].filter((key) => !has(key));

  if (missing.length === 0) {
    return { status: 'pass', evidence: `Organization schema complete (${present.join(', ')})` };
  }
  if (present.length >= 2) {
    return { status: 'partial', evidence: `Organization present, missing: ${missing.join(', ')}` };
  }
  return { status: 'partial', evidence: `bare Organization node: missing ${missing.join(', ')}` };
}

function trustPages(context: ScanContext): CheckResult {
  const pages: readonly (readonly [string, HttpResponse])[] = [
    ['about', context.about],
    ['contact', context.contact],
    ['privacy', context.privacy],
  ];
  const good = pages
    .filter(([, response]) => response.ok && textLengthOf(response) >= TRUST_PAGE_MIN_CHARS)
    .map(([name]) => name);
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
  return { status: 'fail', evidence: 'no about/contact/privacy pages with real content found' };
}

function contentFreshness(context: ScanContext): CheckResult {
  const { document } = context;
  const modifiedMeta =
    document.metaByProperty('article:modified_time') ?? document.metaByProperty('og:updated_time');
  const signals = [
    context.home.headers.has('last-modified') ? 'Last-Modified header' : null,
    modifiedMeta !== undefined ? 'modified-time meta' : null,
    context.jsonLd.hasDateModified ? 'dateModified in JSON-LD' : null,
    document.elements('time').some((element) => element.hasAttr('datetime'))
      ? '<time datetime>'
      : null,
  ].filter((signal): signal is string => signal !== null);

  if (signals.length > 0) return { status: 'pass', evidence: signals.join(', ') };
  return { status: 'fail', evidence: 'no machine-readable freshness signal on homepage' };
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
  const approximateTokens = Math.round(largest / 4 / 1000);
  if (largest <= CONTEXT_BUDGET_CHARS) {
    return {
      status: 'pass',
      evidence: `${lengths.length} page(s) measured, all readable in one pass (largest ≈ ${approximateTokens}K tokens)`,
    };
  }
  return {
    status: 'partial',
    evidence: `largest measured page ≈ ${approximateTokens}K tokens, past what fits in one model pass`,
  };
}

/** Rendered text length of an HTML response. */
function textLengthOf(response: HttpResponse): number {
  return HtmlDocument.parse(response.body).text.length;
}

export const machineContentChecks: readonly CheckDefinition[] = [
  {
    id: 'llms-txt',
    name: 'llms.txt guide',
    category: 'machine-content',
    bucket: 'extended',
    weight: 3,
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
    remediation:
      'Make /about, /contact and /privacy resolve to real pages with substance, not stubs. These URLs are where a machine looks first when deciding whether a business is real.',
    run: trustPages,
  },
  {
    id: 'content-freshness',
    name: 'Content freshness signals',
    category: 'machine-content',
    bucket: 'extended',
    weight: 1,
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
    remediation:
      'This page is too long for a model to read in one pass. Break giant reference pages into smaller linked documents; anything past roughly 100K characters of text gets cut off before a model sees the end.',
    run: contextBudget,
  },
];
