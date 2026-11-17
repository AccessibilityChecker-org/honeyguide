/** The checks of the documents and markup that a site publishes for machines. */

import type { HttpResponse } from '../../net/http-client.js';
import { defineChecks } from '../types.js';
import type { CheckResult, ScanContext, TrustPageKind } from '../types.js';
import { hasMeaningfulValue } from '../analysis/json.js';
import { pageDocument } from '../analysis/pages.js';
import {
  describeAnswer,
  describeMissing,
  describeResponse,
  looksLikeText,
} from '../analysis/responses.js';
import { carriesNoEvidence } from '../../net/http-client.js';
import { isRecord } from '../../validate.js';
import { isOrganizationType } from '../organization-types.js';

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
        evidence: `${llms.requestedUrl} has only ${trimmed.length} characters, which is too short for a guide`,
      };
    }
    return {
      status: 'pass',
      evidence: `${llms.requestedUrl} answered with ${byteLength(llms.body)} bytes of text`,
    };
  }
  if (llmsFull.ok && looksLikeText(llmsFull)) {
    return {
      status: 'partial',
      evidence: `${llmsFull.requestedUrl} answered with text, and ${describeMissing(llms, 'a text file')}`,
    };
  }
  // Not "HTTP 200": a single-page app can answer /llms.txt with its HTML shell.
  if (llms.ok) {
    return {
      status: 'fail',
      evidence: `${llms.requestedUrl} answered with an HTML page, not with a text file`,
    };
  }
  return { status: 'fail', evidence: describeResponse(llms) };
}

async function llmsQuality(context: ScanContext): Promise<CheckResult> {
  const { llms } = context.resources;
  if (!(llms.ok && looksLikeText(llms))) {
    return { status: 'na', evidence: 'the site has no llms.txt, so this check does not apply' };
  }

  const links = markdownLinks(llms.body);
  const problems = formatProblems(llms.body, links);
  const sameOrigin = links
    .filter((href) => isSameOrigin(href, context.origin) || isSameOrigin(href, context.finalOrigin))
    .slice(0, LLMS_LINKS_PROBED);
  const unreadable = await probeLinks(context, sameOrigin);
  if (unreadable.length > 0) {
    problems.push(
      `${unreadable.length} of the ${sameOrigin.length} links that the scanner requested gave no readable content: ${unreadable.join(', ')}`,
    );
  }

  if (problems.length === 0) {
    const probed =
      sameOrigin.length === 0
        ? ''
        : `. The ${sameOrigin.length} links that the scanner requested gave readable content`;
    return {
      status: 'pass',
      evidence: `${llms.requestedUrl} starts with a heading and has ${links.length} links${probed}`,
    };
  }
  // The generic heading is about a file that is too large, so a broken link gets its own heading.
  const heading = llmsProblem(problems, unreadable.length > 0);
  return {
    status: problems.length <= 1 ? 'partial' : 'fail',
    evidence: `${llms.requestedUrl}: ${problems.join('; ')}`,
    ...(heading === undefined ? {} : { problem: heading }),
  };
}

function llmsProblem(problems: readonly string[], hasDeadLinks: boolean): string | undefined {
  if (hasDeadLinks && problems.length === 1) {
    return 'Links in llms.txt do not lead to readable content';
  }
  if (problems.length === 1 && problems[0] === NO_HEADING) {
    return 'llms.txt does not start with a heading, so a model does not read it as an index';
  }
  if (problems.length === 1 && problems[0] === OPEN_FENCE) {
    return 'A code fence in llms.txt has no end, so a parser reads the rest of the file as code';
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

const NO_HEADING = 'the file does not start with a Markdown heading';
const OPEN_FENCE = 'a code fence has no end';

function formatProblems(body: string, links: readonly string[]): string[] {
  const problems: string[] = [];
  if (!/^\s*#/.test(body)) problems.push(NO_HEADING);
  if (links.length === 0) problems.push('the file has no Markdown link');
  if (body.length > LLMS_MAX_CHARS) {
    problems.push(`the file has ${body.length} characters, more than ${LLMS_MAX_CHARS}`);
  }
  if (countCodeFences(body) % 2 !== 0) problems.push(OPEN_FENCE);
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
      evidence: `${response.requestedUrl} answered with ${byteLength(response.body)} bytes of text`,
    };
  }
  if (response.ok) {
    return {
      status: 'fail',
      evidence: `${response.requestedUrl} answered with an HTML page, not with a text file`,
    };
  }
  return { status: 'fail', evidence: describeResponse(response) };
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
  const request = `${response.requestedUrl} with Accept: text/markdown`;

  if (!response.ok) {
    return { status: 'fail', evidence: `${request} ${describeAnswer(response)}` };
  }
  if (!/text\/(?:markdown|plain)/.test(contentType)) {
    const observed = contentType === '' ? 'no Content-Type' : `the Content-Type ${contentType}`;
    return {
      status: 'fail',
      evidence: `${request} answered HTTP ${response.status} with ${observed}, which is not Markdown`,
    };
  }
  if (variesOnAccept(response.headers.text('vary'))) {
    return {
      status: 'pass',
      evidence: `${request} answered with the Content-Type ${contentType} and Vary: Accept`,
    };
  }
  // The site serves Markdown here, so the generic heading ("agents get HTML") would be wrong.
  return {
    status: 'partial',
    evidence: `${request} answered with the Content-Type ${contentType}. The Vary header does not name Accept, so a cache can give a client the wrong variant.`,
    problem:
      'The site sends Markdown, but without Vary: Accept a cache can give agents the HTML variant',
  };
}

function jsonLd(context: ScanContext): CheckResult {
  const { blocks, types, invalid } = context.jsonLd;
  const url = context.page.url;
  if (blocks === 0) return { status: 'fail', evidence: `${url} has no JSON-LD block in its HTML` };

  const listed = [...types];
  const hasIdentityType = listed.some(
    (type) => isOrganizationType(type) || type.toLowerCase() === 'website',
  );
  if (hasIdentityType && invalid === 0) {
    return {
      status: 'pass',
      evidence: `${url} has ${blocks} JSON-LD block(s) with the types ${listed.slice(0, 6).join(', ')}`,
    };
  }
  const unparseable = invalid === 0 ? '' : `, and ${invalid} of them are not valid JSON`;
  const missingType = hasIdentityType ? '' : ' No type is Organization or WebSite.';
  const typeList = listed.slice(0, 5).join(', ') || 'none';
  return {
    status: 'partial',
    evidence: `${url} has ${blocks} JSON-LD block(s)${unparseable}. Types: ${typeList}.${missingType}`,
  };
}

function highValueSchema(context: ScanContext): CheckResult {
  const hits = [...context.jsonLd.types].filter((type) => HIGH_VALUE_TYPES.test(type));
  if (hits.length > 0) {
    return {
      status: 'pass',
      evidence: `${context.page.url} has JSON-LD of the types ${hits.slice(0, 5).join(', ')}`,
    };
  }
  if (context.jsonLd.blocks > 0) {
    return {
      status: 'fail',
      evidence: `${context.page.url} has JSON-LD, and no type in it describes a product, an article or another main entity`,
    };
  }
  return { status: 'fail', evidence: `${context.page.url} has no JSON-LD block in its HTML` };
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
    return {
      status: 'fail',
      evidence: `${context.page.url} has no Organization node in its JSON-LD`,
    };
  }
  const node = `the Organization node of ${context.page.url}`;
  // `contactPoint: {}` is present but empty, and `name: 42` has the wrong type.
  const has = (key: string): boolean =>
    hasMeaningfulValue(organization[key]) && organizationFieldIsTyped(key, organization[key]);
  const present = ['name', 'contactPoint', 'address', 'sameAs', 'logo', 'url'].filter(has);
  const missing = ['name', 'contactPoint', 'address', 'sameAs'].filter((key) => !has(key));

  if (missing.length === 0) {
    return { status: 'pass', evidence: `${node} has ${present.join(', ')}` };
  }
  return {
    status: 'partial',
    evidence: `${node} has ${present.length === 0 ? 'no field of the 6' : present.join(', ')}. Missing: ${missing.join(', ')}`,
  };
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

  const urlOf = (name: TrustPageKind): string =>
    pages.find(([kind]) => kind === name)?.[1].url ?? name;
  const found = good.map((name) => `${name} (${urlOf(name)})`).join(', ');
  const tried = (name: TrustPageKind): string => {
    const response = pages.find(([kind]) => kind === name)?.[1];
    return response === undefined
      ? name
      : `${name} (${describeMissing(response, 'a page of its own')})`;
  };
  if (good.length === 3) {
    return {
      status: 'pass',
      evidence: `the about, contact and privacy pages each have content of their own: ${found}`,
    };
  }
  if (good.length >= 1) {
    return {
      status: 'partial',
      evidence: `the scanner found a page with content of its own for: ${found}. It found no page for: ${missing.map(tried).join(', ')}`,
    };
  }
  const fallbackNote = notFound.ok
    ? `. ${notFound.requestedUrl}, a path that does not exist, answered HTTP ${notFound.status}`
    : '';
  return {
    status: 'fail',
    evidence: `the scanner found no about, contact or privacy page with content of its own: ${missing.map(tried).join(', ')}${fallbackNote}`,
  };
}

function contentFreshness(context: ScanContext): CheckResult {
  const { document } = context;
  const modifiedMeta =
    document.metaByProperty('article:modified_time') ?? document.metaByProperty('og:updated_time');
  // A header or meta tag with an empty or invalid value is not a freshness signal.
  const signals = [
    isDateLike(context.page.headers.text('last-modified')) ? 'a Last-Modified header' : null,
    isDateLike(modifiedMeta) ? 'a modified-time meta tag' : null,
    context.jsonLd.hasDateModified ? 'dateModified in JSON-LD' : null,
    document.elements('time').some((element) => isDateLike(element.attr('datetime')))
      ? 'a <time datetime> element'
      : null,
  ].filter((signal): signal is string => signal !== null);

  const url = context.page.url;
  if (signals.length > 0) {
    return { status: 'pass', evidence: `${url} has ${signals.join(', ')}` };
  }
  return {
    status: 'fail',
    evidence: `${url} has no date of its last change that a machine can read`,
  };
}

/** The size of a page in tokens, at four characters for each token. */
function approximateTokens(chars: number): string {
  const tokens = Math.round(chars / 4);
  return tokens < 1000 ? `${tokens}` : `${Math.round(tokens / 100) / 10}K`;
}

function contextBudget(context: ScanContext): CheckResult {
  const pages = [
    { url: context.page.url, length: context.text.length },
    ...context.interiorPages
      .filter((page) => page.response.ok)
      .map((page) => ({ url: page.url, length: page.document.text.length })),
  ].filter((page) => page.length > 0);
  const lengths = pages.map((page) => page.length);

  if (lengths.length === 0) {
    return {
      status: 'na',
      evidence:
        'the scanner found no text to measure (see server-rendered-content), so this check does not apply',
    };
  }
  const largest = Math.max(...lengths);
  const largestUrl = pages.find((page) => page.length === largest)?.url ?? context.page.url;
  const size = approximateTokens(largest);
  if (largest <= CONTEXT_BUDGET_CHARS) {
    return {
      status: 'pass',
      evidence: `the scanner measured ${lengths.length} page(s). The largest, ${largestUrl}, has approximately ${size} tokens of text, which a model can read in one pass`,
    };
  }
  return {
    status: 'partial',
    evidence: `the scanner measured ${lengths.length} page(s). The largest, ${largestUrl}, has approximately ${size} tokens of text, which is more than a model can read in one pass`,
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
      'Publish /llms.txt: a short Markdown file for language models that states what your site offers and where.',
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
      'Write llms.txt as a list of contents: a heading at the top, and links to the important pages. Keep it short. Close each code fence, and test the links. A machine gets no content from a link that answers with the empty page of your app.',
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
      'Publish /AGENTS.md with instructions for agents on your site. State what they can do, when to use the site, the accepted request rate and the main entry points.',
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
      'Answer a request with `Accept: text/markdown` with a Markdown version of the page, and send `Vary: Accept`. Markdown costs an agent approximately one tenth of the tokens of HTML.',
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
      'Add JSON-LD with the Organization and WebSite types to each page. Add the Product, Article or FAQPage type where it applies. Of the signals that a machine can read, JSON-LD has the most effect on AI search.',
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
      'Add markup for your main entities. Use Product and Offer for a shop, and Article and Author for content. Use FAQPage for support, and BreadcrumbList for navigation.',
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
      'Complete the Organization node: your name, how to contact you (contactPoint), your address (address), and your other profiles (sameAs). With few fields, an AI system cannot connect the data to your organisation.',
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
      'Publish an about page, a contact page and a privacy page, each with content of its own. Link to them from the homepage. A machine follows those links, or requests /about, /contact and /privacy, when it decides if a business is real.',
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
      'Give the date of the last change: a Last-Modified header, an article:modified_time or og:updated_time meta tag, or dateModified in JSON-LD. Agents rate a source with no date, or with an old date, lower.',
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
      'This page is too long for a model to read in one pass. Divide a very long reference page into smaller pages with links between them. A model does not read the text after approximately 100,000 characters.',
    run: contextBudget,
  },
]);
