/**
 * Emerging signals: adoption of standards too new to require. Each detected
 * signal adds one point up to a cap. Never required, never penalised, so a site
 * that ignores all of them can still score 100.
 *
 * Adding a signal is one entry below: `{ id, detect(context) }` returning an
 * evidence string when present and `null` when not.
 */

import { CODE_CONTAINERS } from '../html/document.js';
import type { ScanContext, EmergingSignal } from './types.js';
import { REQUIRED_FIELDS } from './required-fields.js';
import { AI_BOTS } from './bots.js';
import {
  elementsWithAttribute,
  escapeRegExp,
  isUsefulJsonDocument,
  looksLikeCommerce,
  looksLikeText,
  storefrontMcp,
} from './support.js';

export const EMERGING_CAP = 5;

export interface EmergingDefinition {
  readonly id: string;
  detect(context: ScanContext): string | null;
}

export const EMERGING_SIGNALS: readonly EmergingDefinition[] = [
  {
    id: 'llms-full-txt',
    detect: (context: ScanContext): string | null =>
      context.resources.llmsFull.ok && looksLikeText(context.resources.llmsFull)
        ? `${context.resources.llmsFull.requestedUrl} answered with a text file`
        : null,
  },
  {
    id: 'web-bot-auth',
    detect: (context: ScanContext): string | null =>
      isUsefulJsonDocument(context.resources.botAuth, REQUIRED_FIELDS.botAuth)
        ? `${context.resources.botAuth.requestedUrl} answered with a Web Bot Auth key directory (RFC 9421)`
        : null,
  },
  {
    id: 'oauth-protected-resource',
    detect: (context: ScanContext): string | null =>
      isUsefulJsonDocument(
        context.resources.oauthProtectedResource,
        REQUIRED_FIELDS.oauthProtectedResource,
      )
        ? `${context.resources.oauthProtectedResource.requestedUrl} answered with protected-resource metadata (RFC 9728)`
        : null,
  },
  {
    id: 'content-signals',
    detect: (context: ScanContext): string | null => {
      if (!context.robots.ok || !/content-signal:/i.test(context.robots.body)) return null;
      return `${context.robots.requestedUrl} has Content-Signal lines`;
    },
  },
  {
    id: 'api-catalog',
    detect: (context: ScanContext): string | null =>
      isUsefulJsonDocument(context.resources.apiCatalog, REQUIRED_FIELDS.apiCatalog)
        ? `${context.resources.apiCatalog.requestedUrl} answered with an API catalog (RFC 9727)`
        : null,
  },
  {
    id: 'agent-skills',
    detect: (context: ScanContext): string | null =>
      isUsefulJsonDocument(context.resources.skills, REQUIRED_FIELDS.skills)
        ? `${context.resources.skills.requestedUrl} answered with an Agent Skills index`
        : null,
  },
  { id: 'webmcp', detect: detectWebMcp },
  {
    id: 'ucp',
    detect: (context: ScanContext): string | null =>
      isUsefulJsonDocument(context.resources.ucp, REQUIRED_FIELDS.ucp) &&
      !looksLikeCommerce(context)
        ? `${context.resources.ucp.requestedUrl} answered with a UCP profile, and the scanner found no shop on the site`
        : null,
  },
  {
    id: 'explicit-ai-policy',
    detect: (context: ScanContext): string | null => {
      if (!context.robots.ok) return null;
      const addressed = AI_BOTS.some((bot) =>
        new RegExp(`user-agent:\\s*${escapeRegExp(bot)}`, 'i').test(context.robots.body),
      );
      return addressed ? `${context.robots.requestedUrl} has rules that name AI agents` : null;
    },
  },
  {
    id: 'x402-payments',
    detect: (context: ScanContext): string | null => {
      if (isUsefulJsonDocument(context.resources.x402, REQUIRED_FIELDS.x402)) {
        return `${context.resources.x402.requestedUrl} answered with an x402 payment descriptor`;
      }
      if (context.page.headers.has('x-payment-info')) {
        return `${context.page.url} sends an x-payment-info header (MPP)`;
      }
      return null;
    },
  },
  {
    id: 'ap2-payments',
    detect: (context: ScanContext): string | null => {
      const card = context.resources.a2aCard;
      const advertisesPayments =
        isUsefulJsonDocument(card, REQUIRED_FIELDS.a2aCard) && /payment/i.test(card.body);
      if (!advertisesPayments) return null;
      return `the agent card at ${card.requestedUrl} names a payments capability (AP2)`;
    },
  },
  {
    id: 'mcp-quality',
    detect: (context: ScanContext): string | null => {
      const report = context.mcpReport;
      if (report === null || report.total < 5 || report.passing < 4) return null;
      return `the MCP server passed ${report.passing} of ${report.total} quality checks (--probe)`;
    },
  },
];

// ---------------------------------------------------------------------------
// WebMCP
//
// WebMCP lets a page register named tools with typed schemas so an agent can
// call them instead of reading the DOM and guessing. A site can expose it five
// ways, and a fetch-based scan can see four:
//
//   1. runtime registration through document.modelContext (navigator.
//      modelContext on the origin trial). Visible only when the caller supplies
//      `probePage`, because it happens after JavaScript runs.
//   2. declarative form annotations: toolname / tooldescription attributes the
//      browser turns into a tool schema. Plain markup, plainly visible.
//   3. an in-page script that registers tools. The call is visible; the tools
//      it registers are not.
//   4. a platform's inline declaration -- Shopify writes `window.Shopify.MCP =
//      { enabled, mcpEndpoint, tools }` on every storefront and loads an
//      adapter that registers those tools. The declaration names the tools.
//   5. a /.well-known/webmcp.json manifest. Not in the spec: a convention some
//      edge platforms publish when they stamp WebMCP onto a site.
//
// Precision matters more than recall here. Sites that WRITE ABOUT WebMCP put
// the API name in prose, meta keywords, code samples, comments and string
// literals, and reporting those as implementations was a real false positive
// found by running this against live sites. So: declarative attributes are read
// from parsed markup and ignored inside code-sample containers, and the
// imperative call must survive having comments and string literals stripped out
// of the script body.
// ---------------------------------------------------------------------------

// Only the calls that REGISTER something. `unregisterTool` and `clearContext`
// are the opposite, and matching any method credited a page for tearing down.
const MODEL_CONTEXT_CALL =
  /\b(?:document|navigator)\.modelContext\s*\??\.\s*(?:registerTool|registerTools|provideContext)\s*\(/;

function detectWebMcp(context: ScanContext): string | null {
  const routes: string[] = [];

  const runtimeRoute = runtimeRegistrationRoute(context);
  if (runtimeRoute !== null) routes.push(runtimeRoute);

  // `toolname=""` declares nothing.
  const declarative = elementsWithAttribute(context.document, 'toolname', CODE_CONTAINERS).filter(
    (element) => (element.attr('toolname') ?? '').trim() !== '',
  );
  if (declarative.length > 0) {
    routes.push(`${declarative.length} declarative form tool(s)`);
  }

  if (hasImperativeRegistration(context)) routes.push('in-page script registration');
  const platformRoute = storefrontRoute(context);
  if (platformRoute !== null) routes.push(platformRoute);
  if (isUsefulJsonDocument(context.resources.webmcp, REQUIRED_FIELDS.webmcp)) {
    routes.push('manifest at /.well-known/webmcp.json');
  }

  if (routes.length === 0) return null;

  // Say plainly what a fetch-based scan cannot see, so a partial answer is not
  // read as a complete one.
  const blindSpot =
    context.pageProbe === null
      ? '; tools registered by JavaScript at runtime are not visible to a fetch-based scan'
      : '';
  return `WebMCP: ${routes.join('; ')}${blindSpot}`;
}

/** Tools a caller's browser saw registered after the page's JavaScript ran. */
function runtimeRegistrationRoute(context: ScanContext): string | null {
  const probedTools = context.pageProbe?.tools ?? null;
  if (probedTools === null || probedTools.length === 0) return null;
  const names = probedTools
    .map((tool) => tool.name)
    .filter((name): name is string => name !== undefined && name !== '');
  const shown = names.slice(0, 4).join(', ');
  const ellipsis = names.length > 4 ? ', …' : '';
  const detail = shown === '' ? '' : ` (${shown}${ellipsis})`;
  return `${probedTools.length} tool(s) registered at runtime${detail}`;
}

/** The storefront platform's inline declaration, as one WebMCP route. */
function storefrontRoute(context: ScanContext): string | null {
  const platform = storefrontMcp(context);
  if (platform === null) return null;
  const count = platform.tools.length;
  const shown = platform.tools.slice(0, 3).join(', ');
  const named = count === 0 ? '' : ` (${shown}${count > 3 ? ', …' : ''})`;
  return `${platform.platform} storefront adapter declaring ${count} tool(s)${named}`;
}

function hasImperativeRegistration(context: ScanContext): boolean {
  // An empty `<script type="application/mcp">` declares nothing either.
  const mcpScriptType = context.document
    .elements('script')
    .some(
      (script) =>
        /^application\/mcp(?:\+json)?$/i.test((script.attr('type') ?? '').trim()) &&
        script.rawContents.trim() !== '',
    );
  if (mcpScriptType) return true;

  return context.document
    .inlineScriptBodies()
    .some((body) => MODEL_CONTEXT_CALL.test(stripJsCommentsAndStrings(body)));
}

/**
 * Remove comments, string literals and regular expressions from JavaScript.
 *
 * Not a JavaScript parser, and it does not need to be: the question is only
 * whether an API call survives once prose and quoted text are gone.
 *
 * Regular expressions are skipped because otherwise they break the scan in the
 * other direction: `/['"]/` is an ordinary character class, and treating its
 * quote as a string opener swallowed everything to the next newline — which in
 * a minified script is the rest of the file, hiding any registration after it.
 * Whether a `/` opens a regex or divides is decided by what precedes it, the
 * usual heuristic; a misread costs one detection, never a false one.
 */
export function stripJsCommentsAndStrings(source: string): string {
  let output = '';
  // The last few emitted characters, kept separately. `output.slice(-16)` per
  // `/` looks cheap and is not: it flattens the accumulated rope every time,
  // which made stripping quadratic in script length all over again.
  let tail = '';
  let index = 0;
  const { length } = source;

  const emit = (text: string): void => {
    output += text;
    tail =
      tail.length + text.length > REGEX_CONTEXT_CHARS
        ? (tail + text).slice(-REGEX_CONTEXT_CHARS)
        : tail + text;
  };

  while (index < length) {
    const char = source[index] ?? '';
    const skipped = skipNonCode(source, index, tail);
    if (skipped === null) {
      emit(char);
      index += 1;
      continue;
    }
    index = skipped.end;
    if (skipped.spacer) emit(' ');
  }
  return output;
}

/**
 * If a comment, string or regular expression starts here, where it ends.
 *
 * `spacer` says whether to leave a space in its place: a line comment already
 * ends at a newline the caller will copy, everything else needs one so that
 * `a"x"b` does not become `ab`.
 */
function skipNonCode(
  source: string,
  index: number,
  emitted: string,
): { end: number; spacer: boolean } | null {
  const char = source[index] ?? '';
  const next = source[index + 1];

  if (char === '/') return skipSlashForm(source, index, next, emitted);
  if (QUOTES.has(char)) return { end: skipStringLiteral(source, index, char), spacer: true };
  return null;
}

const QUOTES: ReadonlySet<string> = new Set(['"', "'", '`']);

/** A `/` opens a line comment, a block comment, a regular expression, or divides. */
function skipSlashForm(
  source: string,
  index: number,
  next: string | undefined,
  emitted: string,
): { end: number; spacer: boolean } | null {
  if (next === '/') {
    const lineEnd = source.indexOf('\n', index);
    return { end: lineEnd === -1 ? source.length : lineEnd, spacer: false };
  }
  if (next === '*') {
    const commentEnd = source.indexOf('*/', index + 2);
    return { end: commentEnd === -1 ? source.length : commentEnd + 2, spacer: true };
  }
  if (opensRegex(emitted)) return { end: skipRegexLiteral(source, index), spacer: true };
  return null;
}

/** Characters after which a `/` begins a regular expression rather than divides. */
const BEFORE_REGEX: ReadonlySet<string> = new Set([
  '(',
  ',',
  '=',
  ':',
  '[',
  '!',
  '&',
  '|',
  '?',
  '{',
  '}',
  ';',
  '+',
  '-',
  '*',
  '%',
  '<',
  '>',
  '~',
  '^',
]);

/**
 * How much of the emitted output to look at.
 *
 * Only the last non-space character and a possible keyword before it matter,
 * and `delete` is the longest keyword in the list. Passing the WHOLE
 * output-so-far made stripping quadratic in script length: every `/` in a
 * minified bundle trimmed and re-scanned everything before it.
 */
const REGEX_CONTEXT_CHARS = 16;

/** Keywords after which a `/` begins a regular expression. */
const KEYWORDS_BEFORE_REGEX = /\b(?:return|typeof|case|in|of|delete|void|new|do|else)$/;

function opensRegex(emitted: string): boolean {
  const trimmed = emitted.trimEnd();
  if (trimmed === '') return true;
  const last = trimmed.charAt(trimmed.length - 1);
  return BEFORE_REGEX.has(last) || KEYWORDS_BEFORE_REGEX.test(trimmed);
}

/**
 * Consume a regular expression literal, character class included.
 *
 * A `/` inside `[...]` does not end the literal, and an unterminated literal
 * means this `/` was division after all, so it stops at the newline rather
 * than eating the rest of the file.
 */
function skipRegexLiteral(source: string, start: number): number {
  let index = start + 1;
  let inClass = false;
  while (index < source.length) {
    const char = source[index];
    if (char === '\\') {
      index += 2;
      continue;
    }
    if (char === '\n') return index;
    if (inClass) {
      if (char === ']') inClass = false;
    } else if (char === '[') {
      inClass = true;
    } else if (char === '/') {
      return index + 1;
    }
    index += 1;
  }
  return source.length;
}

function skipStringLiteral(source: string, start: number, quote: string): number {
  let index = start + 1;
  while (index < source.length) {
    const char = source[index];
    if (char === '\\') {
      index += 2;
      continue;
    }
    if (char === quote) return index + 1;
    // An unterminated single- or double-quoted string cannot span a newline.
    if (quote !== '`' && char === '\n') return index;
    index += 1;
  }
  return source.length;
}

/** Run every signal. A signal that throws is treated as absent, never fatal. */
export function collectEmerging(context: ScanContext): EmergingSignal[] {
  const found: EmergingSignal[] = [];
  for (const signal of EMERGING_SIGNALS) {
    let evidence: string | null;
    try {
      evidence = signal.detect(context);
    } catch {
      evidence = null;
    }
    if (evidence !== null) found.push({ id: signal.id, evidence });
  }
  return found;
}
