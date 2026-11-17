/**
 * Emerging signals: adoption of standards too new to require. Each detected signal adds one point,
 * up to a maximum. A signal is one entry below: `{ id, detect(context) }`.
 */

import { errorMessage } from '../errors.js';
import { CODE_CONTAINERS } from '../html/document.js';
import type { ScanContext, EmergingSignal } from './types.js';
import { REQUIRED_FIELDS } from './required-fields.js';
import { AI_BOTS } from './bots.js';
import { detectAiPreferences } from './analysis/ai-preferences.js';
import { looksLikeCommerce } from './analysis/commerce.js';
import { isUsefulJsonDocument } from './analysis/json.js';
import { elementsWithAttribute } from './analysis/pages.js';
import { looksLikeText } from './analysis/responses.js';
import { storefrontMcp } from './analysis/storefront-mcp.js';
import { escapeRegExp } from './analysis/text.js';

/** The maximum number of points from emerging signals. */
export const EMERGING_CAP = 5;

export interface EmergingDefinition {
  readonly id: string;
  detect(context: ScanContext): string | null;
}

/** The emerging signals, in report order. */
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
  { id: 'ai-preferences', detect: detectAiPreferences },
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

// WebMCP lets a page register named tools with typed schemas, in five ways:
//
//   1. Runtime registration through document.modelContext. Visible only with `probePage`.
//   2. Form annotations: toolname and tooldescription attributes.
//   3. An in-page script that registers tools. The scan sees the call, not the tools.
//   4. An inline declaration of a platform, which names the tools (Shopify).
//   5. A /.well-known/webmcp.json manifest. A convention, not in the spec.
//
// A site that writes about WebMCP has the API name in text, code samples and string literals. So
// the scan ignores the attributes in code-sample containers, and looks for the call in the
// script body without comments and strings.

// Only the calls that register something, not `unregisterTool` and `clearContext`.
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

  const blindSpot =
    context.pageProbe === null
      ? '; tools registered by JavaScript at runtime are not visible to a fetch-based scan'
      : '';
  return `WebMCP: ${routes.join('; ')}${blindSpot}`;
}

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

function storefrontRoute(context: ScanContext): string | null {
  const platform = storefrontMcp(context);
  if (platform === null) return null;
  const count = platform.tools.length;
  const shown = platform.tools.slice(0, 3).join(', ');
  const named = count === 0 ? '' : ` (${shown}${count > 3 ? ', …' : ''})`;
  return `${platform.platform} storefront adapter declaring ${count} tool(s)${named}`;
}

function hasImperativeRegistration(context: ScanContext): boolean {
  // An empty `<script type="application/mcp">` declares nothing.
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
 * Remove comments, string literals and regular expressions from JavaScript. Not a parser: the
 * character before a `/` decides between a regular expression and a division. A wrong decision can
 * hide an API call, but cannot invent one.
 */
export function stripJsCommentsAndStrings(source: string): string {
  let output = '';
  // The last emitted characters, kept apart: `output.slice(-16)` for each `/` is quadratic.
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
 * The end of the comment, string or regular expression that starts here. `spacer` says whether a
 * space replaces it, so that `a"x"b` does not become `ab`.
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

/** The emitted characters that the regex decision reads: sufficient for the longest keyword. */
const REGEX_CONTEXT_CHARS = 16;

/** The keywords after which a `/` opens a regular expression. */
const KEYWORDS_BEFORE_REGEX = /\b(?:return|typeof|case|in|of|delete|void|new|do|else)$/;

function opensRegex(emitted: string): boolean {
  const trimmed = emitted.trimEnd();
  if (trimmed === '') return true;
  const last = trimmed.charAt(trimmed.length - 1);
  return BEFORE_REGEX.has(last) || KEYWORDS_BEFORE_REGEX.test(trimmed);
}

/** Skip a regular expression literal. One without an end was a division: stop at the newline. */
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
    // A string in single or double quotes cannot continue after a newline.
    if (quote !== '`' && char === '\n') return index;
    index += 1;
  }
  return source.length;
}

/** Run each signal. A signal that throws counts as absent, and a warning gives the reason. */
export function collectEmerging(context: ScanContext): EmergingSignal[] {
  const found: EmergingSignal[] = [];
  for (const signal of EMERGING_SIGNALS) {
    let evidence: string | null;
    try {
      evidence = signal.detect(context);
    } catch (error) {
      context.warnings.push(`${signal.id} could not be detected: ${errorMessage(error)}`);
      evidence = null;
    }
    if (evidence !== null) found.push({ id: signal.id, evidence });
  }
  return found;
}
