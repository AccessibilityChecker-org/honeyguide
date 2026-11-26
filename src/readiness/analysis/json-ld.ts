import type { HtmlDocument } from '../../html/document.js';
import { isRecord } from '../../validate.js';
import type { JsonLdSummary } from '../scan-types.js';
import { isOrganizationType } from '../organization-types.js';

/** The limits of a JSON-LD walk: a deep remote document can exhaust the stack or the time. */
const MAX_JSON_LD_DEPTH = 64;

const MAX_JSON_LD_NODES = 20_000;

interface JsonWalkFrame {
  readonly value: unknown;
  readonly depth: number;
}

function* walkJson(root: unknown): Generator<Readonly<Record<string, unknown>>> {
  const stack: JsonWalkFrame[] = [{ value: root, depth: 0 }];
  let visited = 0;

  while (stack.length > 0) {
    const frame = stack.pop();
    if (frame === undefined) break;
    if (frame.depth > MAX_JSON_LD_DEPTH) continue;
    visited += 1;
    if (visited > MAX_JSON_LD_NODES) return;

    const { value, depth } = frame;
    if (Array.isArray(value)) {
      for (let index = value.length - 1; index >= 0; index -= 1) {
        stack.push({ value: value[index], depth: depth + 1 });
      }
      continue;
    }
    if (!isRecord(value)) continue;

    yield value;
    const entries = Object.values(value);
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      const child = entries[index];
      if (child !== null && typeof child === 'object') {
        stack.push({ value: child, depth: depth + 1 });
      }
    }
  }
}

function collectTypes(node: unknown, into: Set<string>): void {
  for (const record of walkJson(node)) {
    const declared = record['@type'];
    for (const type of Array.isArray(declared) ? declared : [declared]) {
      if (typeof type === 'string') into.add(type);
    }
  }
}

function findNodeOfType(
  node: unknown,
  matches: (type: string) => boolean,
): Readonly<Record<string, unknown>> | null {
  for (const record of walkJson(node)) {
    const declared = record['@type'];
    const types = Array.isArray(declared) ? declared : [declared];
    if (types.some((type) => typeof type === 'string' && matches(type))) return record;
  }
  return null;
}

/** Summarise each JSON-LD block on a page. A block that does not parse is counted. */
export function summarizeJsonLd(document: HtmlDocument): JsonLdSummary {
  const types = new Set<string>();
  let invalid = 0;
  let organization: Readonly<Record<string, unknown>> | null = null;
  let hasDateModified = false;

  const blocks = document.jsonLdBlocks();
  for (const block of blocks) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(block);
    } catch {
      invalid += 1;
      continue;
    }
    collectTypes(parsed, types);
    organization ??= findNodeOfType(parsed, isOrganizationType);
    if (!hasDateModified && hasPlausibleDateDeep(parsed, 'dateModified')) hasDateModified = true;
  }
  return { blocks: blocks.length, types, invalid, organization, hasDateModified };
}

/**
 * Can the text be the date of a change? It must parse, and its year must be from 1995 to the next
 * year: a template can write `dateModified: "0000"`.
 */
export function isPlausibleDate(value: string): boolean {
  const trimmed = value.trim();
  if (!/\d{4}/.test(trimmed)) return false;
  const parsed = Date.parse(trimmed);
  if (Number.isNaN(parsed)) return false;
  const year = new Date(parsed).getUTCFullYear();
  return year >= 1995 && year <= new Date().getUTCFullYear() + 1;
}

/** Does a node have `key` with a value that can be a date? `""`, `null` and `"TBD"` cannot. */
export function hasPlausibleDateDeep(node: unknown, key: string): boolean {
  for (const record of walkJson(node)) {
    const value = record[key];
    // A JSON-LD value is read as it is. Date.parse refuses a date with whitespace around it.
    if (typeof value === 'string' && value === value.trim() && isPlausibleDate(value)) return true;
  }
  return false;
}
