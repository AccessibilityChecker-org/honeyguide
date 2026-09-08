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
import {
  AI_BOTS,
  elementsWithAttribute,
  escapeRegExp,
  isJsonResponse,
  looksLikeCommerce,
  looksLikeText,
} from './support.js';

export const EMERGING_CAP = 5;

interface EmergingDefinition {
  readonly id: string;
  detect(context: ScanContext): string | null;
}

export const EMERGING_SIGNALS: readonly EmergingDefinition[] = [
  {
    id: 'llms-full-txt',
    detect: (context: ScanContext): string | null =>
      context.resources.llmsFull.ok && looksLikeText(context.resources.llmsFull)
        ? 'llms-full.txt published'
        : null,
  },
  {
    id: 'web-bot-auth',
    detect: (context: ScanContext): string | null =>
      isJsonResponse(context.resources.botAuth) ? 'Web Bot Auth key directory (RFC 9421)' : null,
  },
  {
    id: 'oauth-protected-resource',
    detect: (context: ScanContext): string | null =>
      isJsonResponse(context.resources.oauthProtectedResource)
        ? 'RFC 9728 protected-resource metadata'
        : null,
  },
  {
    id: 'content-signals',
    detect: (context: ScanContext): string | null => {
      if (!context.robots.ok || !/content-signal:/i.test(context.robots.body)) return null;
      return 'Content-Signal declarations in robots.txt';
    },
  },
  {
    id: 'api-catalog',
    detect: (context: ScanContext): string | null =>
      isJsonResponse(context.resources.apiCatalog) ? 'RFC 9727 api-catalog' : null,
  },
  {
    id: 'agent-skills',
    detect: (context: ScanContext): string | null =>
      isJsonResponse(context.resources.skills) ? 'Agent Skills index' : null,
  },
  { id: 'webmcp', detect: detectWebMcp },
  {
    id: 'ucp',
    detect: (context: ScanContext): string | null =>
      isJsonResponse(context.resources.ucp) && !looksLikeCommerce(context)
        ? 'UCP profile (beyond detected surfaces)'
        : null,
  },
  {
    id: 'explicit-ai-policy',
    detect: (context: ScanContext): string | null => {
      if (!context.robots.ok) return null;
      const addressed = AI_BOTS.some((bot) =>
        new RegExp(`user-agent:\\s*${escapeRegExp(bot)}`, 'i').test(context.robots.body),
      );
      return addressed ? 'robots.txt addresses AI agents by name (deliberate policy)' : null;
    },
  },
  {
    id: 'x402-payments',
    detect: (context: ScanContext): string | null => {
      if (isJsonResponse(context.resources.x402)) {
        return 'x402 payment descriptor at /.well-known/x402';
      }
      if (context.home.headers.has('x-payment-info')) {
        return 'x-payment-info header on homepage (MPP)';
      }
      return null;
    },
  },
  {
    id: 'ap2-payments',
    detect: (context: ScanContext): string | null => {
      const card = context.resources.a2aCard;
      if (!isJsonResponse(card) || !/payment/i.test(card.body)) return null;
      return 'A2A agent card advertises a payments capability (AP2)';
    },
  },
  {
    id: 'mcp-quality',
    detect: (context: ScanContext): string | null => {
      const report = context.mcpReport;
      if (report === null || report.total < 5 || report.passing < 4) return null;
      return `live MCP server passed ${report.passing}/${report.total} quality checks (--probe)`;
    },
  },
];

// ---------------------------------------------------------------------------
// WebMCP
//
// WebMCP lets a page register named tools with typed schemas so an agent can
// call them instead of reading the DOM and guessing. A site can expose it four
// ways, and a fetch-based scan can see three:
//
//   1. runtime registration through document.modelContext (navigator.
//      modelContext on the origin trial). Visible only when the caller supplies
//      `probePage`, because it happens after JavaScript runs.
//   2. declarative form annotations: toolname / tooldescription attributes the
//      browser turns into a tool schema. Plain markup, plainly visible.
//   3. an in-page script that registers tools. The call is visible; the tools
//      it registers are not.
//   4. a /.well-known/webmcp.json manifest. Not in the spec: a convention some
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

const MODEL_CONTEXT_CALL = /\b(?:document|navigator)\.modelContext\s*\??\.\s*[A-Za-z$_][\w$]*\s*\(/;

function detectWebMcp(context: ScanContext): string | null {
  const routes: string[] = [];

  const probedTools = context.pageProbe?.tools ?? null;
  if (probedTools !== null && probedTools.length > 0) {
    const names = probedTools
      .map((tool) => tool.name)
      .filter((name): name is string => name !== undefined && name !== '');
    const shown = names.slice(0, 4).join(', ');
    const ellipsis = names.length > 4 ? ', …' : '';
    const detail = shown === '' ? '' : ` (${shown}${ellipsis})`;
    routes.push(`${probedTools.length} tool(s) registered at runtime${detail}`);
  }

  const declarative = elementsWithAttribute(context.document, 'toolname', CODE_CONTAINERS);
  if (declarative.length > 0) {
    routes.push(`${declarative.length} declarative form tool(s)`);
  }

  if (hasImperativeRegistration(context)) routes.push('in-page script registration');
  if (isJsonResponse(context.resources.webmcp)) {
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

function hasImperativeRegistration(context: ScanContext): boolean {
  const mcpScriptType = context.document
    .elements('script')
    .some((script) => /^application\/mcp(?:\+json)?$/i.test((script.attr('type') ?? '').trim()));
  if (mcpScriptType) return true;

  return context.document
    .inlineScriptBodies()
    .some((body) => MODEL_CONTEXT_CALL.test(stripJsCommentsAndStrings(body)));
}

/**
 * Remove comments and string literals from JavaScript source.
 *
 * Not a JavaScript parser, and it does not need to be: the question is only
 * whether an API call survives once prose and quoted text are gone. Regular
 * expression literals are left alone, since a regex containing a
 * `document.modelContext.x(` call is not a case worth the ambiguity.
 */
export function stripJsCommentsAndStrings(source: string): string {
  let output = '';
  let index = 0;
  const { length } = source;

  while (index < length) {
    const char = source[index] ?? '';
    const next = source[index + 1];

    if (char === '/' && next === '/') {
      const lineEnd = source.indexOf('\n', index);
      index = lineEnd === -1 ? length : lineEnd;
      continue;
    }
    if (char === '/' && next === '*') {
      const commentEnd = source.indexOf('*/', index + 2);
      index = commentEnd === -1 ? length : commentEnd + 2;
      output += ' ';
      continue;
    }
    if (char === '"' || char === "'" || char === '`') {
      index = skipStringLiteral(source, index, char);
      output += ' ';
      continue;
    }
    output += char;
    index += 1;
  }
  return output;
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
