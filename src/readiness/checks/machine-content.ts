/**
 * Machine-readable content checks: the documents and markup a site publishes
 * specifically so that machines can understand it.
 */

import type { HttpResponse } from '../../net/http-client.js';
import type { CheckDefinition, CheckResult, ScanContext, TrustPageKind } from '../types.js';
import {
  describeAnswer,
  describeMissing,
  describeResponse,
  hasMeaningfulValue,
  looksLikeText,
  pageDocument,
} from '../support.js';
import { carriesNoEvidence } from '../../net/http-client.js';
import { isRecord } from '../../validate.js';
import { isOrganizationType } from '../organization-types.js';

/** UTF-8 size, since evidence describes these numbers as bytes. */
function byteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

/** Does this attribute hold something that could be a date? */
/**
 * A freshness value has to parse AND be a plausible date.
 *
 * `Date.parse` accepts "12 foo 2024" and "2024-99-99"-adjacent junk in some
 * engines, and any year at all; a template that emits `dateModified: "0000"`
 * or a `Last-Modified: Thu, 01 Jan 1970` placeholder is not evidence the page
 * is current. Anything before the web or more than a year ahead is rejected.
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

/** HTML allows bare years and year-months, which Date.parse rejects on its own. */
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
  // "HTTP 200" would describe the opposite of the finding: the common failure
  // here is a single-page app answering /llms.txt with its own HTML shell.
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
  // The generic heading is about a bloated file. When the only fault is a
  // broken link, saying so beats sending someone to trim a short document.
  const heading = llmsProblem(problems, unreadable.length > 0);
  return {
    status: problems.length <= 1 ? 'partial' : 'fail',
    evidence: `${llms.requestedUrl}: ${problems.join('; ')}`,
    ...(heading === undefined ? {} : { problem: heading }),
  };
}

/** A heading that matches the fault actually found. */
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

/**
 * Same ORIGIN, not the same prefix.
 *
 * `https://example.com.evil.test/a` starts with `https://example.com`, so a
 * prefix test would pull a lookalike host into the set of links this scan
 * fetches on the site's behalf.
 */
function isSameOrigin(href: string, origin: string): boolean {
  try {
    return new URL(href).origin === origin;
  } catch {
    return false;
  }
}

/**
 * The absolute URLs in markdown links, `[text](https://…)`.
 *
 * Sliced out rather than matched with `/\]\((https?:\/\/[^)\s]+)\)/g`. That
 * pattern's `[^)\s]+` is greedy and unbounded, so at every `](http://` the
 * engine ran to the end of the input, failed to find `)`, and backtracked one
 * character at a time: a megabyte of `](http://` — a site-controlled llms.txt,
 * within its own cap — took ninety seconds of blocked event loop, which no
 * deadline or abort signal can interrupt.
 */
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

/**
 * How many lines open or close a fenced code block.
 *
 * Counted line by line rather than with `/^\s*(?:```|~~~)/gm`, because `\s`
 * matches a newline: from every line start the engine ran to the end of the
 * whitespace run and backtracked, which is quadratic in a site-controlled
 * document. Leading whitespace before a fence is spaces or tabs, never a
 * newline, so nothing is lost.
 */
function countCodeFences(body: string): number {
  let fences = 0;
  for (const line of body.split('\n')) {
    if (/^[ \t]*(?:```|~~~)/.test(line)) fences += 1;
  }
  return fences;
}

const NO_HEADING = 'the file does not start with a Markdown heading';
const OPEN_FENCE = 'a code fence has no end';

/** Everything wrong with the document's shape, before any link is fetched. */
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

/** Enough rendered text that a non-rendering agent gets something from the page. */
const LINKED_PAGE_MIN_CHARS = 200;

/**
 * Probe the linked documents and report the ones an agent could not read.
 *
 * Two things matter here. The probes run concurrently, because they are
 * independent and the shared HTTP gate already bounds how many are in flight;
 * awaiting them one at a time only spends the scan's deadline. And a 200 with a
 * JavaScript shell in it is not the linked material: the claim is that the
 * links lead to content, so the content has to be there.
 */
async function probeLinks(context: ScanContext, links: readonly string[]): Promise<string[]> {
  const outcomes = await Promise.all(
    links.map(async (href) => {
      // Memoised on the origin: the links are llms.txt's, not this page's, and
      // a second page scanned against the same origin must not probe them again.
      const memo = context.originProbes.links;
      let pending = memo.get(href);
      if (pending === undefined) {
        pending = context.http.get(href, { maxBytes: probeCap(context) });
        memo.set(href, pending);
      }
      const probe = await pending;
      // A probe an earlier scan's budget refused is still not evidence here.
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
  // "HTTP 200" would describe the opposite of the finding: a single-page app
  // answers every unknown path with its own HTML shell.
  if (response.ok) {
    return {
      status: 'fail',
      evidence: `${response.requestedUrl} answered with an HTML page, not with a text file`,
    };
  }
  return { status: 'fail', evidence: describeResponse(response) };
}

/**
 * Does `Vary` list the `Accept` field itself?
 *
 * Vary carries a comma-separated list of field NAMES, so a substring test also
 * matches `Accept-Encoding`, which says nothing about content negotiation on
 * `Accept`.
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

  // An error page is not a Markdown rendition, whatever its Content-Type says.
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
  // Markdown IS served here; the generic heading ("agents get HTML") would
  // contradict the evidence one line below it.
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

/** A string, or JSON-LD's language-tagged form of one: `{ "@value": "Acme", "@language": "en" }`. */
const isText = (value: unknown): boolean =>
  typeof value === 'string' || (isRecord(value) && typeof value['@value'] === 'string');

/**
 * schema.org's expected type for each Organization property this check credits.
 *
 * In JSON-LD every property value is a SET, so an array of acceptable values is
 * always acceptable too: `"name": ["Acme Inc", "Acme"]` is an ordinary
 * serialisation, and a table of scalars refused it as "missing name".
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
  // `contactPoint: {}`, `address: ''` and `sameAs: []` are present and useless,
  // and `name: 42` or `sameAs: {}` are present and WRONG. The claim is
  // completeness, so each value has to contain something of the type schema.org
  // gives that property.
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
  // A read of a response that the scan never sent marks the check unmeasured.
  // The verdicts come from these responses and the soft-404 page, so the check
  // reads all of them.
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
  // Presence is not the signal; a parseable, plausible date is. A header or
  // meta tag carrying an empty or invalid value was credited as freshness.
  const signals = [
    isDateLike(context.page.headers.text('last-modified')) ? 'a Last-Modified header' : null,
    isDateLike(modifiedMeta) ? 'a modified-time meta tag' : null,
    context.jsonLd.hasDateModified ? 'dateModified in JSON-LD' : null,
    // An empty datetime attribute carries no date, so it is not a signal.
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

/**
 * A page's size in tokens, at the usual four-characters-per-token estimate.
 *
 * Rounding straight to thousands reported "≈ 0K tokens" for every page under
 * about 2,000 characters, which is most pages: the evidence line asserted the
 * page contained approximately nothing.
 */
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

export const machineContentChecks: readonly CheckDefinition[] = [
  {
    id: 'llms-txt',
    name: 'llms.txt guide',
    category: 'machine-content',
    bucket: 'extended',
    weight: 3,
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
    remediation:
      'Publish /AGENTS.md with instructions for agents on your site: what they can do, when to use your site, the request rate that you accept, and the important entry points.',
    run: agentsMd,
  },
  {
    id: 'markdown-negotiation',
    name: 'Markdown content negotiation',
    category: 'machine-content',
    bucket: 'extended',
    weight: 2,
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
    remediation:
      'Add JSON-LD with the Organization and WebSite types to each page, and the Product, Article or FAQPage type where it applies. Of the signals that a machine can read, JSON-LD has the most effect on AI search.',
    run: jsonLd,
  },
  {
    id: 'high-value-schema',
    name: 'High-value schema types',
    category: 'machine-content',
    bucket: 'extended',
    weight: 2,
    remediation:
      'Add markup for your main entities: Product and Offer for a shop, Article and Author for content, FAQPage for support, and BreadcrumbList for navigation.',
    run: highValueSchema,
  },
  {
    id: 'org-schema-completeness',
    name: 'Organization schema completeness',
    category: 'machine-content',
    bucket: 'extended',
    weight: 2,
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
    remediation:
      'Publish an about page, a contact page and a privacy page, each with content of its own, and link to them from the homepage. A machine follows those links, or requests /about, /contact and /privacy, when it decides if a business is real.',
    run: trustPages,
  },
  {
    id: 'content-freshness',
    name: 'Content freshness signals',
    category: 'machine-content',
    bucket: 'extended',
    weight: 1,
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
    remediation:
      'This page is too long for a model to read in one pass. Divide a very long reference page into smaller pages with links between them. A model does not read the text after approximately 100,000 characters.',
    run: contextBudget,
  },
];
