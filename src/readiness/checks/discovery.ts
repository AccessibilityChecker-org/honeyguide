/**
 * Discovery checks: can an agent find the site and get through the front door?
 *
 * Core-bucket weights across all check files sum to 75, which a test enforces.
 */

import { wasNeverSent } from '../../net/http-client.js';
import type { CheckDefinition, CheckResult, ScanContext } from '../types.js';
import { SCORED_BOTS, TRAINING_BOTS } from '../bots.js';
import { describeStatus, isChallengePage, isRootDisallowed, parseRobots } from '../support.js';
import type { RobotsPolicy } from '../support.js';

const JS_REDIRECT = /(?:window\.|document\.)?location(?:\.href)?\s*=|location\.replace\s*\(/i;
const STUB_TEXT_LIMIT = 300;

/** The share of scored bots blocked at which the robots.txt check fails. */
const FAIL_SHARE = 0.75;
/** How many blocked bots the evidence names before it cuts the list. */
const LISTED_BOTS = 6;
/**
 * A WAF can allow a bot only from the IP addresses of its provider, so a
 * pass or a block here is evidence about the user-agent rules only.
 */
const PROBE_ORIGIN_NOTE =
  'a probe carries the user-agent name only and does not come from the IP addresses of its provider';

function httpAccessibility(context: ScanContext): CheckResult {
  const { home } = context;
  if (!home.ok) {
    const detail = home.failure === null ? '' : ` (${home.failure.message})`;
    return { status: 'fail', evidence: `homepage returned ${describeStatus(home)}${detail}` };
  }
  const contentType = home.headers.text('content-type');
  // `home.ok` is any 2xx, so the status has to be read rather than assumed: a
  // 203 or 206 homepage was reported as "HTTP 200 but ...".
  if (!contentType.includes('html')) {
    return {
      status: 'partial',
      evidence: `HTTP ${home.status} but Content-Type is "${contentType}"`,
    };
  }
  if (isChallengePage(context.html)) {
    return {
      status: 'fail',
      evidence: `HTTP ${home.status} but the body is a bot-challenge page`,
    };
  }
  return { status: 'pass', evidence: `HTTP ${home.status}, ${contentType}` };
}

/** Every directive name the robots meta tag and `X-Robots-Tag` define. */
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

/** A directive, and the crawler it was scoped to. `null` means every crawler. */
interface ScopedDirective {
  readonly agent: string | null;
  readonly name: string;
}

/**
 * Split a robots value into scoped directives.
 *
 * Two things have to be told apart, and both use a colon. `max-image-preview:none`
 * is a directive with an argument — matching the raw string reported `noindex`
 * on a page saying `index, follow, max-image-preview:none`. `googlebot: noindex`
 * is a rule scoped to one crawler, which `X-Robots-Tag` allows: dropping
 * everything before the colon read `googlebot` as the directive name and lost
 * the `noindex`, while still counting a following `nofollow` as site-wide — so
 * the same policy written in two orders produced two different verdicts.
 *
 * A token that is a known directive name is the first case; anything else is a
 * user-agent scope.
 *
 * A scope is honoured only for the directive it is written against, not for
 * the ones after it — even though `X-Robots-Tag: googlebot: noindex, nofollow`
 * does scope both. Duplicate headers arrive joined as `"value, value"`, so the
 * header boundary is already gone by the time this runs, and carrying the
 * scope forward let a CDN's `googlebot: notranslate` swallow the application's
 * own site-wide `noindex` and report the page as indexable. Stopping at the
 * token errs the other way: a later directive in a genuinely scoped header is
 * read as site-wide, which costs the site half a check rather than hiding a
 * real barrier.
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
 * Does a scoped rule bear on agent readiness?
 *
 * An unscoped rule applies to everyone. A rule scoped to one crawler only
 * matters here if that crawler is one of the AI agents being measured: a
 * `googlebot: noindex` is a search-engine policy, not an agent barrier, and a
 * `gptbot: noindex` is a training opt-out, which the score does not count.
 */
function bearsOnAgents(directive: ScopedDirective): boolean {
  const { agent } = directive;
  return agent === null || agent === '*' || SCORED_BOT_NAMES.has(agent);
}

function metaRobotsIndexable(context: ScanContext): CheckResult {
  const metaRobots = context.document.metaByName('robots') ?? '';
  const headerRobots = context.home.headers.text('x-robots-tag');
  // The meta tag's own scope is its `name` attribute, and only `name="robots"`
  // is read, so its directives are never crawler-scoped.
  const directives = [
    ...parseRobotsDirectives(metaRobots).map((entry) => ({ ...entry, agent: null })),
    ...parseRobotsDirectives(headerRobots),
  ]
    .filter(bearsOnAgents)
    .map((entry) => entry.name);
  const declared = metaRobots || headerRobots;

  if (directives.includes('noindex') || directives.includes('none')) {
    return { status: 'fail', evidence: `noindex directive found (${declared})` };
  }
  if (directives.includes('nofollow')) {
    return { status: 'partial', evidence: `nofollow directive found (${declared})` };
  }
  return {
    status: 'pass',
    evidence:
      declared === '' ? 'no restrictive robots directives' : `robots directives: ${declared}`,
  };
}

function agentUaReachability(context: ScanContext): CheckResult {
  const probes = context.uaProbes;
  if (probes === null) {
    return { status: 'na', evidence: 'user-agent probes disabled (--no-ua-probes)' };
  }
  if (!context.home.ok) {
    return {
      status: 'na',
      evidence: 'homepage unreachable for the baseline client: see http-accessibility',
    };
  }

  // A probe that was never sent says nothing about the site. The recording
  // getters that guard the other fan-out groups were never applied to
  // `uaProbes`, and the refusals happen during `buildContext`, before
  // `runOneCheck` can compare its counter — so a spent request budget or an
  // abandoned origin produced "all AI agent user-agents blocked", weight 7,
  // with a remediation blaming the operator's WAF.
  const unsent = probes.filter((probe) => wasNeverSent(probe.response.failure));
  if (unsent.length > 0) {
    const names = unsent.map((probe) => probe.name).join(', ');
    return { status: 'na', evidence: `not measured: no request was sent as ${names}` };
  }

  // A probe that never received an HTTP response cannot support a claim about
  // what the server did with it. The check used to fold these into `blocked`,
  // so a transport failure produced "all AI agent user-agents blocked" with a
  // remediation telling the operator to fix their bot manager — asserting one
  // cause from an observation that cannot distinguish it from another. A WAF
  // that resets connections looks the same, so this is `partial` and says what
  // was actually seen.
  const noAnswer = probes.filter((probe) => probe.response.status === 0);
  if (noAnswer.length === probes.length) {
    const names = noAnswer.map((probe) => probe.name).join(', ');
    return {
      status: 'partial',
      evidence: `no response for any AI agent user-agent (${names}): connection failed, which may be a block or a transient fault`,
    };
  }

  const blocked = probes.filter(
    (probe) => !probe.response.ok || isChallengePage(probe.response.body),
  );
  if (blocked.length === 0) {
    const names = probes.map((probe) => probe.name).join(', ');
    return {
      status: 'pass',
      evidence: `homepage served to all ${probes.length} AI agent user-agents (${names}); ${PROBE_ORIGIN_NOTE}`,
    };
  }
  const describe = (): string =>
    blocked.map((probe) => `${probe.name} (${describeStatus(probe.response)})`).join(', ');
  if (blocked.length < probes.length) {
    return { status: 'partial', evidence: `blocked for: ${describe()}; ${PROBE_ORIGIN_NOTE}` };
  }
  return {
    status: 'fail',
    evidence: `all AI agent user-agents blocked: ${describe()}; ${PROBE_ORIGIN_NOTE}`,
  };
}

function aiCrawlerAccess(context: ScanContext): CheckResult {
  const { robots } = context;
  // RFC 9309 §2.3.1.4: a 5xx for robots.txt means "unavailable", and a crawler
  // MUST assume the whole site is disallowed until it recovers. That is the
  // opposite of the 4xx case, and reporting both as "default-allow" credited a
  // site whose robots.txt was down as open to every agent.
  if (robots.status >= 500) {
    return {
      status: 'fail',
      evidence: `robots.txt returned ${describeStatus(robots)}: crawlers must treat the site as fully disallowed while it does`,
      // The generic heading and its steps talk about Disallow rules; there is
      // no file to review. The fix is to make the path answer at all.
      problem: 'robots.txt is failing to load, which crawlers treat as a blanket disallow',
    };
  }
  if (!robots.ok) {
    return {
      status: 'partial',
      evidence: `no robots.txt (${describeStatus(robots)}): default-allow, but policy is undeclared`,
    };
  }
  const groups = parseRobots(robots.body, context.origin);
  const note = trainingNote(groups);
  const blocked = SCORED_BOTS.filter((bot) => isRootDisallowed(groups, bot));
  const scope = `${SCORED_BOTS.length} search crawlers and assistant agents`;
  if (blocked.length === 0) {
    return {
      status: 'pass',
      evidence: `robots.txt present; none of ${scope} blocked from /${note}`,
    };
  }
  const cut = blocked.length > LISTED_BOTS ? '…' : '';
  const listed = blocked.slice(0, LISTED_BOTS).join(', ');
  if (blocked.length >= SCORED_BOTS.length * FAIL_SHARE || isRootDisallowed(groups, '*')) {
    return {
      status: 'fail',
      evidence: `blocks ${blocked.length}/${scope} from /: ${listed}${cut}${note}`,
    };
  }
  // The generic partial heading says there is no robots.txt; there is one, and
  // it blocks some crawlers. The heading has to describe THIS outcome.
  return {
    status: 'partial',
    evidence: `blocks ${blocked.length}/${scope} from /: ${listed}${note}`,
    problem: `robots.txt blocks ${blocked.length} of ${scope}`,
  };
}

/**
 * A block of training crawlers is a policy choice that does not stop a person
 * who asks an assistant, so the check reports it and gives it no score.
 */
function trainingNote(groups: RobotsPolicy): string {
  const blocked = TRAINING_BOTS.filter((bot) => isRootDisallowed(groups, bot));
  if (blocked.length === 0) return '';
  return `; training crawlers: na (not scored), ${blocked.length}/${TRAINING_BOTS.length} blocked: ${blocked.join(', ')}`;
}

function sitemapDiscoverable(context: ScanContext): CheckResult {
  const declared =
    context.robots.ok && parseRobots(context.robots.body, context.origin).sitemaps().length > 0;
  const reachable = context.sitemapHead.ok;
  if (declared && reachable) {
    return { status: 'pass', evidence: 'declared in robots.txt and reachable' };
  }
  if (declared) {
    return {
      status: 'partial',
      evidence: 'declared in robots.txt (default path not probed OK)',
    };
  }
  if (reachable) {
    return {
      status: 'partial',
      evidence: '/sitemap.xml reachable but not declared in robots.txt',
    };
  }
  return {
    status: 'fail',
    evidence: 'no Sitemap: line in robots.txt and /sitemap.xml not reachable',
  };
}

function agentFriendly404(context: ScanContext): CheckResult {
  const { notFound } = context;
  const status = notFound.status;
  if (status === 404 || status === 410) {
    const helpful = /sitemap|llms\.txt/i.test(notFound.body) || notFound.body.includes('href=');
    const extra = helpful ? ' and the body links somewhere useful' : '';
    return { status: 'pass', evidence: `nonexistent path returns HTTP ${status}${extra}` };
  }
  if (status === 200) {
    return {
      status: 'fail',
      evidence:
        'nonexistent path returns HTTP 200 (soft 404): agents cannot tell a miss from a hit',
    };
  }
  if (status === 0) {
    const reason = notFound.failure?.message ?? 'network error';
    return { status: 'partial', evidence: `probe failed (${reason})` };
  }
  return { status: 'partial', evidence: `nonexistent path returns HTTP ${status}` };
}

function redirectHygiene(context: ScanContext): CheckResult {
  if (!context.home.ok) return { status: 'na', evidence: 'homepage unreachable' };

  const metaRefresh = context.document
    .elements('meta')
    .some((element) => (element.attr('http-equiv') ?? '').toLowerCase() === 'refresh');
  if (metaRefresh) {
    return {
      status: 'fail',
      evidence: 'homepage is a meta-refresh stub: non-JS agents never leave it',
    };
  }

  // A genuine stub has nothing else on it. A tiny page that still offers links
  // or a search form is minimal, not a redirect stub.
  const tiny = context.text.length < STUB_TEXT_LIMIT;
  const hasAffordances = context.document.links().length > 0 || context.document.has('form');
  const scripts = context.document.inlineScriptBodies().join('\n');
  if (tiny && !hasAffordances && JS_REDIRECT.test(scripts)) {
    return { status: 'fail', evidence: 'homepage is a near-empty JavaScript-redirect stub' };
  }
  return { status: 'pass', evidence: 'no meta-refresh or JavaScript-redirect stubs' };
}

export const discoveryChecks: readonly CheckDefinition[] = [
  {
    id: 'http-accessibility',
    name: 'Site reachable over plain HTTP',
    category: 'discovery',
    bucket: 'core',
    weight: 7,
    remediation:
      'Serve the homepage with HTTP 200 and Content-Type text/html to a generic client. Agents cannot recover from challenge pages or 403s on the front door.',
    run: httpAccessibility,
  },
  {
    id: 'meta-robots-indexable',
    name: 'Homepage is indexable',
    category: 'discovery',
    bucket: 'core',
    weight: 3,
    remediation:
      'Remove noindex from the homepage meta robots tag and X-Robots-Tag header. A noindexed homepage is invisible to every AI search surface.',
    run: metaRobotsIndexable,
  },
  {
    id: 'agent-ua-reachability',
    name: 'Reachable as an AI agent',
    category: 'discovery',
    bucket: 'core',
    weight: 7,
    remediation:
      'Your WAF or bot manager is turning away AI agents at the door. Add the assistant agents you want to serve (ChatGPT-User, Claude-User, Perplexity-User) to its allow rules. This check tests real requests, so fixing robots.txt alone will not change the result.',
    run: agentUaReachability,
  },
  {
    id: 'ai-crawler-access',
    name: 'AI crawlers not blanket-blocked (robots.txt)',
    category: 'discovery',
    bucket: 'core',
    weight: 5,
    remediation:
      'Review robots.txt: allow at least the agentic fetchers (Claude-User, ChatGPT-User, Perplexity-User) on user-facing paths. Blocking training crawlers is a legitimate choice; blocking on-demand agents turns customers away.',
    run: aiCrawlerAccess,
  },
  {
    id: 'sitemap',
    name: 'XML sitemap discoverable',
    category: 'discovery',
    bucket: 'core',
    weight: 4,
    remediation:
      'Publish /sitemap.xml and declare it in robots.txt with a `Sitemap:` line so agents can enumerate your pages without crawling.',
    run: sitemapDiscoverable,
  },
  {
    id: 'agent-friendly-404',
    name: 'Missing pages fail honestly',
    category: 'discovery',
    bucket: 'core',
    weight: 4,
    remediation:
      'Missing pages should answer with status 404, not a 200 that renders the app shell. A soft 404 makes every URL look valid to a machine. Bonus points for a 404 body that links somewhere useful.',
    run: agentFriendly404,
  },
  {
    id: 'redirect-hygiene',
    name: 'No stub redirects',
    category: 'discovery',
    bucket: 'core',
    weight: 3,
    remediation:
      'Use HTTP-level redirects (301/302) instead of a meta refresh or a script that sets location. A client that does not run JavaScript stops at the stub page and goes no further.',
    run: redirectHygiene,
  },
];
