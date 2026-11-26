/**
 * The user-agent strings of the probes that `agent-ua-reachability` sends. Each string is the one
 * that the provider of the agent documents.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import { PROBE_USER_AGENTS } from '../../src/readiness/index.js';
import { RICH_HOME } from '../support/fixtures.js';
import { fetchWith } from '../support/net.js';
import { checksById, routedFetch, scanWithFetch } from '../support/readiness.js';

const SITE = 'https://waf.example';

const HOME = { headers: { 'content-type': 'text/html' }, chunks: [RICH_HOME] };

/** A scan of a site whose WAF answers 403 to each user agent that `blocks` matches. */
async function scanBehindWaf(
  blocks: RegExp,
  robots = 'User-agent: *\nAllow: /\n',
): Promise<{ report: Awaited<ReturnType<typeof scanWithFetch>>; userAgents: string[] }> {
  const routed = routedFetch({ '/': HOME, '/robots.txt': { chunks: [robots] } });
  const waf = fetchWith(async (url: string, init: RequestInit) => {
    const headers = (init.headers ?? {}) as Record<string, string>;
    if (blocks.test(headers['user-agent'] ?? '')) return new Response('Forbidden', { status: 403 });
    return routed.fetch(url, init);
  });
  const report = await scanWithFetch(SITE, waf);
  const userAgents = routed.requests
    .filter((request) => new URL(request.url).pathname === '/')
    .map((request) => request.headers['user-agent'] ?? '');
  return { report, userAgents };
}

const NO_USER_AGENT = /no user agent has this text/;

describe('readiness: the user agents of the probes', () => {
  it('has the string that Google documents for Google-Agent', () => {
    // https://developers.google.com/crawling/docs/crawlers-fetchers/google-agent
    // Google writes the Chrome version as W.X.Y.Z.
    const userAgent = new Map(PROBE_USER_AGENTS).get('Google-Agent') ?? '';
    assert.equal(
      userAgent.replace(/Chrome\/\d+\.\d+\.\d+\.\d+/, 'Chrome/W.X.Y.Z'),
      'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko; compatible; ' +
        'Google-Agent; +https://developers.google.com/crawling/docs/crawlers-fetchers/google-agent) ' +
        'Chrome/W.X.Y.Z Safari/537.36',
    );
    assert.match(userAgent, /Chrome\/\d+\.0\.0\.0 /);
  });

  it('has the string that Meta documents for Meta-ExternalFetcher', () => {
    // https://developers.facebook.com/docs/sharing/webmasters/web-crawlers/
    assert.equal(
      new Map(PROBE_USER_AGENTS).get('meta-externalfetcher'),
      'meta-externalfetcher/1.1',
    );
  });

  it('sends one homepage request for each agent, in a fixed sequence', async () => {
    const names = PROBE_USER_AGENTS.map(([name]) => name);
    assert.deepEqual(names, [
      'ChatGPT-User',
      'Claude-User',
      'Perplexity-User',
      'Google-Agent',
      'meta-externalfetcher',
    ]);
    const { report, userAgents } = await scanBehindWaf(NO_USER_AGENT);
    for (const [name, userAgent] of PROBE_USER_AGENTS) {
      assert.equal(userAgents.filter((sent) => sent === userAgent).length, 1, name);
    }
    const reach = checksById(report)['agent-ua-reachability'];
    assert.equal(reach?.status, 'pass', reach?.evidence);
    assert.match(
      reach.evidence,
      /answered each of the 5 agent user agents with the homepage \(ChatGPT-User, Claude-User, Perplexity-User, Google-Agent, meta-externalfetcher\)/,
    );
  });

  it('reports a WAF that blocks only the agent of Google, or only the agent of Meta', async () => {
    for (const [blocks, name] of [
      [/Google-Agent/, 'Google-Agent'],
      [/meta-externalfetcher/, 'meta-externalfetcher'],
    ] as const) {
      const { report } = await scanBehindWaf(blocks);
      const reach = checksById(report)['agent-ua-reachability'];
      assert.equal(reach?.status, 'partial', reach?.evidence);
      assert.ok(
        reach.evidence.includes(
          `blocked 1 of the 5 agent user agents: ${name} (answered HTTP 403)`,
        ),
        reach.evidence,
      );
    }
  });

  it('does not score a robots.txt rule for the two agents, which can ignore robots.txt', async () => {
    const robots = ['Google-Agent', 'meta-externalfetcher']
      .map((token) => `User-agent: ${token}\nDisallow: /\n`)
      .join('\n');
    const { report } = await scanBehindWaf(NO_USER_AGENT, robots);
    const access = checksById(report)['ai-crawler-access'];
    assert.equal(access?.status, 'pass', access?.evidence);
    assert.match(access.evidence, /blocks none of the 7 search crawlers and assistant agents/);
  });

  it('counts a robots.txt group for one of the two agents as an AI policy', async () => {
    for (const token of ['Google-Agent', 'meta-externalfetcher']) {
      const { report } = await scanBehindWaf(NO_USER_AGENT, `User-agent: ${token}\nAllow: /\n`);
      const signals = report.buckets.emerging.signals.map((signal) => signal.id);
      assert.ok(signals.includes('explicit-ai-policy'), token);
    }
  });
});
