/**
 * AI usage preferences in the form of the IETF AIPREF drafts. A site states them in the
 * `Content-Usage` response header, or in a `Content-Usage` rule of robots.txt.
 *
 * - The header and the rule: draft-ietf-aipref-attach-05
 *   https://datatracker.ietf.org/doc/html/draft-ietf-aipref-attach-05
 * - The categories and the values: draft-ietf-aipref-vocab-08
 *   https://datatracker.ietf.org/doc/html/draft-ietf-aipref-vocab-08
 */

import type { ScanContext } from '../scan-types.js';

/** The categories of vocab-08, section 4. A reader ignores each other label. */
const CATEGORIES = ['train-ai', 'ai-use', 'search'] as const;

/** `y` allows the usage and `n` disallows it. Each other value leaves the preference unknown. */
const VALUES: ReadonlySet<string> = new Set(['y', 'n']);

/** A key of a structured field dictionary (RFC 9651, section 3.2). */
const KEY = /^[a-z*][a-z0-9_.*-]*$/;

/**
 * The preferences that `value` states, as `label=value` texts. `value` is a structured field
 * dictionary. The last value of a key applies, and a parameter has no meaning. When the
 * dictionary does not parse, each preference is unknown (vocab-08, section 6).
 */
function statedPreferences(value: string): string[] {
  const last = new Map<string, string>();
  for (const member of value.split(',')) {
    const [item = ''] = member.split(';');
    const [key = '', ...rest] = item.trim().split('=');
    if (!KEY.test(key)) return [];
    last.set(key, rest.join('='));
  }
  return CATEGORIES.filter((category) => VALUES.has(last.get(category) ?? '')).map(
    (category) => `${category}=${last.get(category)}`,
  );
}

/** A `Content-Usage` rule of robots.txt, with the text after the colon and before a comment. */
const RULE = /^[ \t]*content-usage[ \t]*:([^#\n]*)/gim;

/** The path pattern that a rule can have before its preferences, and the space after it. */
const PATH_PATTERN = /^\/\S*\s+/;

function robotsPreferences(robots: string): string[] {
  for (const [, text = ''] of robots.matchAll(RULE)) {
    const stated = statedPreferences(text.trim().replace(PATH_PATTERN, ''));
    if (stated.length > 0) return stated;
  }
  return [];
}

/** The evidence of the emerging signal `ai-preferences`, or `null` when the site states none. */
export function detectAiPreferences(context: ScanContext): string | null {
  const header = statedPreferences(context.page.headers.get('content-usage') ?? '');
  if (header.length > 0) {
    return `${context.page.url} sends the header Content-Usage with the preferences ${header.join(', ')}`;
  }
  const rule = context.robots.ok ? robotsPreferences(context.robots.body) : [];
  if (rule.length > 0) {
    return `${context.robots.requestedUrl} has a Content-Usage rule with the preferences ${rule.join(', ')}`;
  }
  return null;
}
