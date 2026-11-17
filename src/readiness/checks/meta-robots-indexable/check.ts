import type { CheckDefinition, CheckResult, ScanContext } from '../../scan-types.js';
import { SCORED_BOTS } from '../../bots.js';

/** Each directive name that the robots meta tag and `X-Robots-Tag` define. */
const ROBOTS_DIRECTIVES: ReadonlySet<string> = new Set([
  'all',
  'noindex',
  'nofollow',
  'none',
  'noarchive',
  'nositelinkssearchbox',
  'nosnippet',
  'indexifembedded',
  'max-snippet',
  'max-image-preview',
  'max-video-preview',
  'notranslate',
  'noimageindex',
  'unavailable_after',
]);

/** A directive, and the crawler that it applies to. `null` means each crawler. */
interface ScopedDirective {
  readonly agent: string | null;
  readonly name: string;
}

/**
 * Split a robots value into scoped directives. `max-image-preview:none` is a directive with an
 * argument, and `googlebot: noindex` is a rule for one crawler: a token that is no known directive
 * name is a scope.
 *
 * A scope applies only to the directive next to it. Duplicate headers arrive joined with a comma,
 * so a scope that continued could hide the site-wide `noindex` of a second header.
 *
 * @see https://developers.google.com/search/docs/crawling-indexing/robots-meta-tag
 */
function parseRobotsDirectives(raw: string): ScopedDirective[] {
  const parsed: ScopedDirective[] = [];

  for (const part of raw.split(',')) {
    const text = part.trim();
    if (text === '') continue;
    const colon = text.indexOf(':');
    const head = (colon === -1 ? text : text.slice(0, colon)).trim().toLowerCase();

    if (colon === -1 || ROBOTS_DIRECTIVES.has(head)) {
      parsed.push({ agent: null, name: head });
      continue;
    }
    const scoped =
      text
        .slice(colon + 1)
        .trim()
        .toLowerCase()
        .split(':')[0] ?? '';
    if (scoped !== '') parsed.push({ agent: head, name: scoped });
  }
  return parsed;
}

const SCORED_BOT_NAMES: ReadonlySet<string> = new Set(SCORED_BOTS.map((bot) => bot.toLowerCase()));

/**
 * Does a scoped rule affect agent readiness? `googlebot: noindex` is a search-engine policy, and
 * `gptbot: noindex` is a training opt-out, which the score does not count.
 */
function bearsOnAgents(directive: ScopedDirective): boolean {
  const { agent } = directive;
  return agent === null || agent === '*' || SCORED_BOT_NAMES.has(agent);
}

function metaRobotsIndexable(context: ScanContext): CheckResult {
  const metaRobots = context.document.metaByName('robots') ?? '';
  const headerRobots = context.page.headers.text('x-robots-tag');
  // Only `name="robots"` is read, so the directives of the meta tag have no crawler scope.
  const directives = [
    ...parseRobotsDirectives(metaRobots).map((entry) => ({ ...entry, agent: null })),
    ...parseRobotsDirectives(headerRobots),
  ]
    .filter(bearsOnAgents)
    .map((entry) => entry.name);
  const declared = [
    metaRobots === '' ? '' : `meta robots "${metaRobots}"`,
    headerRobots === '' ? '' : `X-Robots-Tag "${headerRobots}"`,
  ]
    .filter((source) => source !== '')
    .join('; ');

  const url = context.page.url;
  if (directives.includes('noindex') || directives.includes('none')) {
    return { status: 'fail', evidence: `${url} has a noindex directive (${declared})` };
  }
  if (directives.includes('nofollow')) {
    return { status: 'partial', evidence: `${url} has a nofollow directive (${declared})` };
  }
  return {
    status: 'pass',
    evidence:
      declared === ''
        ? `${url} has no robots directive`
        : `${url} has robots directives (${declared}), and none of them restricts a crawler`,
  };
}

export const metaRobotsIndexableCheck: CheckDefinition<'meta-robots-indexable'> = {
  id: 'meta-robots-indexable',
  name: 'Homepage is indexable',
  category: 'discovery',
  bucket: 'core',
  weight: 3,
  audiences: ['ai_search_visibility'],
  remediation:
    'Remove noindex from the robots meta tag and from the X-Robots-Tag header of the homepage. No AI search product shows a homepage with noindex.',
  run: metaRobotsIndexable,
};
