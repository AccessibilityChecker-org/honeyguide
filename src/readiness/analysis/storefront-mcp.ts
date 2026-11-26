import { isRecord } from '../../validate.js';
import type { ScanContext } from '../scan-types.js';

/** The characters of a `tools` array in which the scan looks for the closing bracket. */
const MAX_TOOLS_ARRAY_CHARS = 1_000_000;

/** What a storefront platform declares inline about its MCP and WebMCP support. */
export interface StorefrontMcp {
  readonly platform: 'Shopify';
  readonly endpoint: string | null;
  readonly tools: readonly string[];
}

const SHOPIFY_MCP_ENABLED = /window\.Shopify\.MCP\.enabled\s*=\s*true\b/;

const SHOPIFY_MCP_ENDPOINT = /window\.Shopify\.MCP\.mcpEndpoint\s*=\s*"((?:[^"\\]|\\.)*)"/;

const SHOPIFY_MCP_TOOLS = /window\.Shopify\.MCP\.tools\s*=\s*(\[)/;

/**
 * Shopify writes an inline `window.Shopify.MCP = { enabled, mcpEndpoint, tools }` block in each
 * storefront. The read is strict: a theme that only mentions `Shopify.MCP` declares nothing.
 */
export function storefrontMcp(context: ScanContext): StorefrontMcp | null {
  for (const body of context.document.inlineScriptBodies()) {
    if (!SHOPIFY_MCP_ENABLED.test(body)) continue;
    const endpointMatch = SHOPIFY_MCP_ENDPOINT.exec(body);
    const endpoint = endpointMatch === null ? null : httpUrlFromJsonString(endpointMatch[1] ?? '');
    return { platform: 'Shopify', endpoint, tools: declaredToolNames(body) };
  }
  return null;
}

function httpUrlFromJsonString(escaped: string): string | null {
  try {
    const value: unknown = JSON.parse(`"${escaped}"`);
    if (typeof value !== 'string') return null;
    return /^https?:\/\//.test(value) ? value : null;
  } catch {
    return null;
  }
}

function declaredToolNames(body: string): string[] {
  const match = SHOPIFY_MCP_TOOLS.exec(body);
  if (match === null) return [];
  const start = match.index + match[0].length - 1;
  const end = matchingBracket(body, start);
  if (end === -1) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(body.slice(start, end + 1));
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return parsed
    .map((tool) => (isRecord(tool) ? tool['name'] : undefined))
    .filter((name): name is string => typeof name === 'string' && name !== '');
}

/** The index of the `]` that closes the array at `start`. Skips JSON strings. */
function matchingBracket(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  for (
    let index = start;
    index < text.length && index < start + MAX_TOOLS_ARRAY_CHARS;
    index += 1
  ) {
    const char = text.charAt(index);
    if (inString) {
      if (char === '\\') index += 1;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === '[' || char === '{') depth += 1;
    else if (char === ']' || char === '}') {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}
