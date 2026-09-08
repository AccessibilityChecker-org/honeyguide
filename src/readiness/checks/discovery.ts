/**
 * Discovery checks: can an agent find the site and get through the front door?
 *
 * Core-bucket weights across all check files sum to 75, which a test enforces.
 */

import type { CheckDefinition, CheckResult, ScanContext } from '../types.js';
import { AI_BOTS, isChallengePage, isRootDisallowed, parseRobots } from '../support.js';

const JS_REDIRECT = /(?:window\.|document\.)?location(?:\.href)?\s*=|location\.replace\s*\(/i;
const STUB_TEXT_LIMIT = 300;

function httpAccessibility(context: ScanContext): CheckResult {
  const { home } = context;
  if (!home.ok) {
    const detail = home.failure === null ? '' : ` (${home.failure.message})`;
    return { status: 'fail', evidence: `homepage returned HTTP ${home.status}${detail}` };
  }
  const contentType = home.headers.text('content-type');
  if (!contentType.includes('html')) {
    return { status: 'partial', evidence: `HTTP 200 but Content-Type is "${contentType}"` };
  }
  if (isChallengePage(context.html)) {
    return { status: 'fail', evidence: 'HTTP 200 but the body is a bot-challenge page' };
  }
  return { status: 'pass', evidence: `HTTP ${home.status}, ${contentType}` };
}

function metaRobotsIndexable(context: ScanContext): CheckResult {
  const metaRobots = context.document.metaByName('robots') ?? '';
  const headerRobots = context.home.headers.text('x-robots-tag');
  const directives = `${metaRobots},${headerRobots}`.toLowerCase();
  const declared = metaRobots || headerRobots;

  if (/noindex|none\b/.test(directives)) {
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

  const blocked = probes.filter(
    (probe) => !probe.response.ok || isChallengePage(probe.response.body),
  );
  if (blocked.length === 0) {
    const names = probes.map((probe) => probe.name).join(', ');
    return {
      status: 'pass',
      evidence: `homepage served to all ${probes.length} AI agent user-agents (${names})`,
    };
  }
  const describe = (): string =>
    blocked.map((probe) => `${probe.name} (HTTP ${probe.response.status || 'error'})`).join(', ');
  if (blocked.length < probes.length) {
    return { status: 'partial', evidence: `blocked for: ${describe()}` };
  }
  return { status: 'fail', evidence: `all AI agent user-agents blocked: ${describe()}` };
}

function aiCrawlerAccess(context: ScanContext): CheckResult {
  const { robots } = context;
  if (!robots.ok) {
    return {
      status: 'partial',
      evidence: `no robots.txt (HTTP ${robots.status}): default-allow, but policy is undeclared`,
    };
  }
  const groups = parseRobots(robots.body);
  const blocked = AI_BOTS.filter((bot) => isRootDisallowed(groups, bot));
  if (blocked.length === 0) {
    return {
      status: 'pass',
      evidence: `robots.txt present; none of ${AI_BOTS.length} known AI agents blocked from /`,
    };
  }
  const listed = blocked.slice(0, 6).join(', ');
  if (blocked.length >= AI_BOTS.length * 0.75 || isRootDisallowed(groups, '*')) {
    return {
      status: 'fail',
      evidence: `blocks ${blocked.length}/${AI_BOTS.length} AI agents from /: ${listed}…`,
    };
  }
  return {
    status: 'partial',
    evidence: `blocks ${blocked.length}/${AI_BOTS.length} AI agents from /: ${listed}`,
  };
}

function sitemapDiscoverable(context: ScanContext): CheckResult {
  const declared = context.robots.ok && /^sitemap:/im.test(context.robots.body);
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
      'Your WAF or bot manager is turning away AI agents at the door. Add the agent user-agents you want to serve (ClaudeBot, GPTBot, PerplexityBot, ChatGPT-User) to its allow rules. This check tests real requests, so fixing robots.txt alone will not change the result.',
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
