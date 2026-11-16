/**
 * Discovery checks: can an agent find the site and get through the front door?
 *
 * Core-bucket weights across all check files sum to 75, which a test enforces.
 */

import type { CheckDefinition, CheckResult, ScanContext, SitemapReport } from '../types.js';
import { SCORED_BOTS, TRAINING_BOTS } from '../bots.js';
import { isChallengePage } from '../bot-protection.js';
import { describeAnswer, describeResponse, parseRobots } from '../support.js';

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
  'A probe has only the name of the user agent. It does not come from the IP addresses of the provider of the agent.';

function httpAccessibility(context: ScanContext): CheckResult {
  const { page } = context;
  if (!page.ok) {
    const detail = page.failure === null ? '' : `: ${page.failure.message}`;
    return { status: 'fail', evidence: `${describeResponse(page)}${detail}` };
  }
  const contentType = page.headers.text('content-type');
  // `page.ok` is any 2xx, so the status has to be read rather than assumed: a
  // 203 or 206 homepage was reported as "HTTP 200 but ...".
  if (!contentType.includes('html')) {
    return {
      status: 'partial',
      evidence: `${page.url} answered HTTP ${page.status} with the Content-Type "${contentType}", which is not HTML`,
    };
  }
  return {
    status: 'pass',
    evidence: `${page.url} answered HTTP ${page.status} with the Content-Type ${contentType}`,
  };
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
  const headerRobots = context.page.headers.text('x-robots-tag');
  // The meta tag's own scope is its `name` attribute, and only `name="robots"`
  // is read, so its directives are never crawler-scoped.
  const directives = [
    ...parseRobotsDirectives(metaRobots).map((entry) => ({ ...entry, agent: null })),
    ...parseRobotsDirectives(headerRobots),
  ]
    .filter(bearsOnAgents)
    .map((entry) => entry.name);
  const declared = metaRobots || headerRobots;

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
        : `${url} has the robots directives "${declared}", and none of them restricts a crawler`,
  };
}

function agentUaReachability(context: ScanContext): CheckResult {
  const probes = context.uaProbes;
  if (probes === null) {
    return { status: 'na', evidence: 'the user-agent probes are off (--no-ua-probes)' };
  }
  if (!context.page.ok) {
    return {
      status: 'na',
      evidence: `${describeResponse(context.page)} for the scanner (see http-accessibility), so this check does not apply`,
    };
  }
  const site = context.origin;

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
      evidence: `${site} gave no response to the agent user agents (${names}). The cause can be a block or a network fault.`,
    };
  }

  const blocked = probes.filter(
    (probe) => !probe.response.ok || isChallengePage(probe.response.body),
  );
  if (blocked.length === 0) {
    const names = probes.map((probe) => probe.name).join(', ');
    return {
      status: 'pass',
      evidence: `${site} answered each of the ${probes.length} agent user agents with the homepage (${names}). ${PROBE_ORIGIN_NOTE}`,
    };
  }
  const describe = (): string =>
    blocked.map((probe) => `${probe.name} (${describeAnswer(probe.response)})`).join(', ');
  return {
    status: blocked.length < probes.length ? 'partial' : 'fail',
    evidence: `${site} blocked ${blocked.length} of the ${probes.length} agent user agents: ${describe()}. ${PROBE_ORIGIN_NOTE}`,
  };
}

/**
 * The host where the homepage landed, when it is not the host that the user
 * typed. robots.txt, the sitemap and the soft-404 probe come from that host,
 * so the evidence names it.
 */
function landedHost(context: ScanContext): string | null {
  const landed = new URL(context.finalOrigin).host;
  return landed === new URL(context.origin).host ? null : landed;
}

function robotsFile(context: ScanContext): string {
  const host = landedHost(context);
  return host === null ? 'robots.txt' : `${host}/robots.txt`;
}

function aiCrawlerAccess(context: ScanContext): CheckResult {
  const { robots } = context;
  const file = robots.requestedUrl;
  // RFC 9309 §2.3.1.4: a 5xx for robots.txt means "unavailable", and a crawler
  // MUST assume the whole site is disallowed until it recovers. That is the
  // opposite of the 4xx case, and reporting both as "default-allow" credited a
  // site whose robots.txt was down as open to every agent.
  if (robots.status >= 500) {
    return {
      status: 'fail',
      evidence: `${describeResponse(robots)}. A crawler must treat the full site as disallowed until the file answers.`,
      // The generic heading and its steps talk about Disallow rules; there is
      // no file to review. The fix is to make the path answer at all.
      problem:
        'robots.txt gives a server error, and crawlers then treat the full site as disallowed',
    };
  }
  if (!robots.ok) {
    return {
      status: 'partial',
      evidence: `${describeResponse(robots)}, so no rule disallows a crawler and the site declares no policy`,
    };
  }
  const groups = parseRobots(robots.body, context.finalOrigin);
  const training = TRAINING_BOTS.filter((bot) => groups.isRootDisallowed(bot));
  const note =
    training.length === 0
      ? ''
      : `. The file blocks ${training.length} of ${TRAINING_BOTS.length} training crawlers (${training.join(', ')}), and the score does not count them`;
  const blocked = SCORED_BOTS.filter((bot) => groups.isRootDisallowed(bot));
  const scope = `${SCORED_BOTS.length} search crawlers and assistant agents`;
  if (blocked.length === 0) {
    return {
      status: 'pass',
      evidence: `${file} blocks none of the ${scope} from /${note}`,
    };
  }
  const cut = blocked.length > LISTED_BOTS ? '…' : '';
  const listed = blocked.slice(0, LISTED_BOTS).join(', ');
  if (blocked.length >= SCORED_BOTS.length * FAIL_SHARE || groups.isRootDisallowed('*')) {
    return {
      status: 'fail',
      evidence: `${file} blocks ${blocked.length} of the ${scope} from /: ${listed}${cut}${note}`,
    };
  }
  // The generic partial heading says there is no robots.txt; there is one, and
  // it blocks some crawlers. The heading has to describe THIS outcome.
  return {
    status: 'partial',
    evidence: `${file} blocks ${blocked.length} of the ${scope} from /: ${listed}${note}`,
    problem: `robots.txt blocks ${blocked.length} of the ${scope}`,
  };
}

function sitemapDiscoverable(context: ScanContext): CheckResult {
  const { sitemap } = context;
  // A sitemap request the budget or the URL policy refused is no evidence.
  if (sitemap.incomplete) context.access.note();
  const file = robotsFile(context);
  if (sitemap.source === null) return unreadSitemap(sitemap, file);

  const where = `${sitemap.source}${sitemap.isIndex ? ' (a sitemap index)' : ''}`;
  const listed = gradeListedUrls(sitemap, where);
  if (listed !== null) return listed;

  const answered = `${sitemap.samples.length} of ${sitemap.samples.length} sampled URLs answer`;
  if (sitemap.sourceDeclared) {
    return { status: 'pass', evidence: `declared in ${file}: ${where}, ${answered}` };
  }
  const declared =
    sitemap.problems.length > 0
      ? `; ${sitemap.problems.join('; ')}`
      : ` and not declared in ${file}`;
  return { status: 'partial', evidence: `${where} is readable, ${answered}${declared}` };
}

/** A partial result when the listed URLs are missing or dead, else null. */
function gradeListedUrls(sitemap: SitemapReport, where: string): CheckResult | null {
  if (sitemap.urls.length === 0) {
    // For an index, the problems say why its child sitemaps gave no URLs.
    const reasons = sitemap.problems.length > 0 ? `: ${sitemap.problems.join('; ')}` : '';
    return { status: 'partial', evidence: `${where} lists no URLs${reasons}` };
  }
  if (sitemap.samples.length === 0) {
    return { status: 'partial', evidence: `${where} lists no URLs on this site` };
  }
  const dead = sitemap.samples.filter((sample) => !sample.ok);
  if (dead.length === 0) return null;
  const urls = dead.map((sample) => `${sample.url} (${sample.status})`).join(', ');
  return {
    status: 'partial',
    evidence: `${where}: ${dead.length} of ${sitemap.samples.length} sampled URLs did not answer: ${urls}`,
  };
}

/** No sitemap could be read: say why, for each URL that was tried. */
function unreadSitemap(sitemap: SitemapReport, file: string): CheckResult {
  const reasons = sitemap.problems.join('; ');
  // A gzip sitemap is a real sitemap that the scanner cannot open.
  if (sitemap.compressed) {
    return { status: 'partial', evidence: `sitemap found but not read: ${reasons}` };
  }
  const declared =
    sitemap.declared.length > 0
      ? `${file} declares ${sitemap.declared.length} sitemap(s), but none could be read`
      : `no Sitemap: line in ${file}`;
  return { status: 'fail', evidence: `${declared}: ${reasons}` };
}

function agentFriendly404(context: ScanContext): CheckResult {
  const { notFound } = context;
  const status = notFound.status;
  const probe = `${notFound.requestedUrl}, a path that does not exist,`;
  if (status === 404 || status === 410) {
    const helpful = /sitemap|llms\.txt/i.test(notFound.body) || notFound.body.includes('href=');
    const extra = helpful ? ' with a page that has links' : '';
    return { status: 'pass', evidence: `${probe} answered HTTP ${status}${extra}` };
  }
  if (status === 200) {
    return {
      status: 'fail',
      evidence: `${probe} answered HTTP 200, so a client cannot know that the page is missing`,
    };
  }
  if (status === 0) {
    const reason = notFound.failure?.message ?? 'network error';
    return { status: 'partial', evidence: `${describeResponse(notFound)}: ${reason}` };
  }
  return { status: 'partial', evidence: `${probe} answered HTTP ${status}` };
}

function redirectHygiene(context: ScanContext): CheckResult {
  const { page } = context;
  if (!page.ok) {
    return {
      status: 'na',
      evidence: `${describeResponse(page)}, so this check does not apply`,
    };
  }

  const metaRefresh = context.document
    .elements('meta')
    .some((element) => (element.attr('http-equiv') ?? '').toLowerCase() === 'refresh');
  if (metaRefresh) {
    return {
      status: 'fail',
      evidence: `${page.url} redirects with a meta refresh tag, which a client that is not a browser does not follow`,
    };
  }

  // A genuine stub has nothing else on it. A tiny page that still offers links
  // or a search form is minimal, not a redirect stub.
  const tiny = context.text.length < STUB_TEXT_LIMIT;
  const hasAffordances = context.document.links().length > 0 || context.document.has('form');
  const scripts = context.document.inlineScriptBodies().join('\n');
  if (tiny && !hasAffordances && JS_REDIRECT.test(scripts)) {
    return {
      status: 'fail',
      evidence: `${page.url} has almost no text and redirects with JavaScript, which a client without JavaScript does not follow`,
    };
  }
  return {
    status: 'pass',
    evidence: `${page.url} has no meta refresh tag and is not a page that only redirects with JavaScript`,
  };
}

export const discoveryChecks: readonly CheckDefinition[] = [
  {
    id: 'http-accessibility',
    name: 'Site reachable over plain HTTP',
    category: 'discovery',
    bucket: 'core',
    weight: 7,
    remediation:
      'Answer a plain request for the homepage with HTTP 200 and Content-Type text/html. An agent cannot continue after a challenge page or a status 403 on the homepage.',
    run: httpAccessibility,
  },
  {
    id: 'meta-robots-indexable',
    name: 'Homepage is indexable',
    category: 'discovery',
    bucket: 'core',
    weight: 3,
    remediation:
      'Remove noindex from the robots meta tag and from the X-Robots-Tag header of the homepage. No AI search product shows a homepage with noindex.',
    run: metaRobotsIndexable,
  },
  {
    id: 'agent-ua-reachability',
    name: 'Reachable as an AI agent',
    category: 'discovery',
    bucket: 'core',
    weight: 7,
    remediation:
      'Your WAF or bot manager blocks AI agents. Add the assistant agents that you want to serve (ChatGPT-User, Claude-User, Perplexity-User) to its allow rules. This check sends real requests, so a change to robots.txt does not change the result.',
    run: agentUaReachability,
  },
  {
    id: 'ai-crawler-access',
    name: 'AI crawlers not blanket-blocked (robots.txt)',
    category: 'discovery',
    bucket: 'core',
    weight: 5,
    remediation:
      'Examine robots.txt. Allow the assistant agents (Claude-User, ChatGPT-User, Perplexity-User) on the paths that visitors use. A block of training crawlers is a valid decision. A block of assistant agents stops the customers who use them.',
    run: aiCrawlerAccess,
  },
  {
    id: 'sitemap',
    name: 'XML sitemap discoverable',
    category: 'discovery',
    bucket: 'core',
    weight: 4,
    remediation:
      'Publish an XML sitemap, and declare it in robots.txt with a `Sitemap:` line. List only URLs that answer, so that an agent can find your pages without a crawl.',
    run: sitemapDiscoverable,
  },
  {
    id: 'agent-friendly-404',
    name: 'Missing pages fail honestly',
    category: 'discovery',
    bucket: 'core',
    weight: 4,
    remediation:
      'Answer a request for a missing page with status 404. Do not answer with status 200 and the page of the app. With status 200, a machine cannot know that the URL has no page. Put links to other pages on the 404 page.',
    run: agentFriendly404,
  },
  {
    id: 'redirect-hygiene',
    name: 'No stub redirects',
    category: 'discovery',
    bucket: 'core',
    weight: 3,
    remediation:
      'Use an HTTP redirect (301 or 302), and not a meta refresh or a script that sets location. A client that does not run JavaScript stays on the page with the script.',
    run: redirectHygiene,
  },
];
