import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { fetchWith } from '../../../../test/support/net.js';
import { GOOD_ROUTES } from '../../../../test/support/fixtures.js';
import {
  checksById,
  routedFetch,
  scanRoutes,
  scanWithFetch,
} from '../../../../test/support/readiness.js';

describe('readiness: robots.txt bot groups', () => {
  const TRAINING_CRAWLERS = [
    'GPTBot',
    'ClaudeBot',
    'anthropic-ai',
    'Google-Extended',
    'CCBot',
    'Bytespider',
    'Applebot-Extended',
    'Amazonbot',
    'meta-externalagent',
  ];
  const blockAll = (bots: readonly string[]): string =>
    bots.map((bot) => `User-agent: ${bot}\nDisallow: /\n`).join('\n');
  const accessWith = async (robots: string) => {
    const report = await scanRoutes(
      'https://groups.example',
      { ...GOOD_ROUTES, '/robots.txt': { chunks: [robots] } },
      { uaProbes: false },
    );
    return checksById(report)['ai-crawler-access'];
  };

  it('gives full points for access when robots.txt blocks only training crawlers', async () => {
    const check = await accessWith(blockAll(TRAINING_CRAWLERS));
    assert.equal(check?.status, 'pass', check?.evidence);
    assert.match(check?.evidence ?? '', /training crawlers.*the score does not count them/);
    assert.match(check?.evidence ?? '', /blocks 9 of 9 training crawlers \(GPTBot, ClaudeBot, /);
  });

  it('scores a block of an assistant agent or a search crawler', async () => {
    for (const bot of ['Claude-User', 'OAI-SearchBot']) {
      const check = await accessWith(blockAll([bot]));
      assert.equal(check?.status, 'partial', check?.evidence);
      assert.match(check?.evidence ?? '', new RegExp(bot));
      assert.equal(
        check?.problem,
        'robots.txt blocks 1 of the 7 search crawlers and assistant agents',
      );
    }
  });

  it('marks the list of blocked bots as cut only when it leaves bots out', async () => {
    const scored = [
      'OAI-SearchBot',
      'Claude-SearchBot',
      'PerplexityBot',
      'ChatGPT-User',
      'Claude-User',
      'Perplexity-User',
    ];
    const listed = await accessWith(blockAll(scored));
    assert.equal(listed?.status, 'fail', listed?.evidence);
    assert.match(listed?.evidence ?? '', /Claude-User, Perplexity-User$/);

    // A site-wide block with a few bots let through fails on the rule, not the
    // count, and lists only the bots that it blocks.
    const allowed = scored
      .slice(0, 5)
      .map((bot) => `User-agent: ${bot}\nAllow: /\n`)
      .join('\n');
    const few = await accessWith(`User-agent: *\nDisallow: /\n\n${allowed}`);
    assert.equal(few?.status, 'fail', few?.evidence);
    assert.match(
      few?.evidence ?? '',
      /blocks 2 of the 7 .*: Perplexity-User, DuckAssistBot\. The file blocks 9 of 9 training/,
    );

    const cut = await accessWith(blockAll([...scored, 'DuckAssistBot']));
    assert.equal(cut?.status, 'fail', cut?.evidence);
    assert.match(cut?.evidence ?? '', /Perplexity-User…$/);
  });

  it('sends the user-agent probe as assistant agents, not as training crawlers', async () => {
    const seen: string[] = [];
    const { fetch: routed } = routedFetch(GOOD_ROUTES);
    const watchFetch = fetchWith(async (url: string, init: RequestInit) => {
      const headers = (init.headers ?? {}) as Record<string, string>;
      const userAgent = headers['user-agent'] ?? '';
      if (userAgent.includes('compatible;')) seen.push(userAgent);
      return routed(url, init);
    });

    const report = await scanWithFetch('https://probe.example', watchFetch, { uaProbes: true });
    for (const agent of ['ChatGPT-User', 'Claude-User', 'Perplexity-User']) {
      assert.ok(
        seen.some((userAgent) => userAgent.includes(agent)),
        `${agent} not sent: ${seen.join(' | ')}`,
      );
    }
    assert.ok(!seen.some((userAgent) => /ClaudeBot|GPTBot/.test(userAgent)), seen.join(' | '));

    const check = checksById(report)['agent-ua-reachability'];
    assert.equal(check?.status, 'pass', check?.evidence);
    assert.match(check?.evidence ?? '', /does not come from the IP addresses of/);
  });
});

describe('readiness: robots.txt that cannot be fetched', () => {
  it('treats a 5xx as disallow-all, and a 4xx as default-allow', async () => {
    const status = async (code: number): Promise<string> => {
      const report = await scanRoutes(
        'https://r.example',
        { ...GOOD_ROUTES, '/robots.txt': { status: code, headers: {}, chunks: ['down'] } },
        { uaProbes: false },
      );
      const check = report.checks.find((entry) => entry.id === 'ai-crawler-access');
      return `${check?.status ?? 'missing'}: ${check?.evidence ?? ''}`;
    };
    // RFC 9309 §2.3.1.4: unavailable means fully disallowed until it recovers.
    assert.match(await status(503), /^fail.*disallowed/);
    assert.match(await status(404), /^partial.*no rule disallows a crawler/);
  });
});
