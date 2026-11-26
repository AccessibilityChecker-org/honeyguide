import type { CheckDefinition, CheckResult, ScanContext } from '../../types.js';
import { pageDocument } from '../../analysis/pages.js';
import { looksLikeText } from '../../analysis/responses.js';
import { carriesNoEvidence } from '../../../net/http-client.js';

const LLMS_MAX_CHARS = 30_000;

const LLMS_LINKS_PROBED = 3;

/** A link probe needs only sufficient bytes to tell content from an error page. */
const PROBE_CAP = 256 * 1024;

function probeCap(context: ScanContext): number {
  return Math.min(PROBE_CAP, context.options.maxResponseBytes);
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

export const llmsQualityCheck: CheckDefinition<'llms-quality'> = {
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
};
