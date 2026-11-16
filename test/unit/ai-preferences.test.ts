/**
 * The emerging signal `ai-preferences`: a site states AI usage preferences in
 * the form of the IETF AIPREF drafts. The examples are from
 * draft-ietf-aipref-attach-05 and draft-ietf-aipref-vocab-08.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import type { EmergingSignal } from '../../src/readiness/types.js';
import { GOOD_ROUTES, RICH_HOME } from '../support/fixtures.js';
import type { Routes } from '../support/readiness.js';
import { scanRoutes } from '../support/readiness.js';

const SITE = 'https://store.example';

async function signalFor(routes: Routes): Promise<EmergingSignal | undefined> {
  const report = await scanRoutes(SITE, { ...GOOD_ROUTES, ...routes }, { uaProbes: false });
  return report.buckets.emerging.signals.find((signal) => signal.id === 'ai-preferences');
}

const withHeader = (value: string): Routes => ({
  '/': { headers: { 'content-type': 'text/html', 'content-usage': value }, chunks: [RICH_HOME] },
});

const withRobots = (...lines: string[]): Routes => ({
  '/robots.txt': { chunks: [['User-Agent: *', 'Allow: /', ...lines, ''].join('\n')] },
});

describe('emerging signal: ai-preferences', () => {
  it('is not in the report of a site that states no preference', async () => {
    assert.equal(await signalFor({}), undefined);
  });

  it('reads the Content-Usage header of the homepage', async () => {
    const signal = await signalFor(withHeader('train-ai=n'));
    assert.equal(
      signal?.evidence,
      `${SITE} sends the header Content-Usage with the preferences train-ai=n`,
    );
  });

  it('reads a Content-Usage rule in robots.txt', async () => {
    const signal = await signalFor(withRobots('Content-Usage: search=y, train-ai=n'));
    assert.equal(
      signal?.evidence,
      `${SITE}/robots.txt has a Content-Usage rule with the preferences train-ai=n, search=y`,
    );
  });

  it('reads a rule after an empty line and before a line of another kind, as a real site has it', async () => {
    // The first lines of https://www.jwz.org/robots.txt on 2026-11-16.
    const robots = [
      'User-agent: *',
      'Sitemap: /sitemap.xml',
      '',
      'Content-Usage: train-ai=n',
      'License: https://www.dnalounge.com/.well-known/license.xml',
      '',
    ].join('\n');
    const signal = await signalFor({ '/robots.txt': { chunks: [robots] } });
    assert.match(signal?.evidence ?? '', /robots\.txt has a Content-Usage rule .* train-ai=n$/);
  });

  it('names the header when the site has both', async () => {
    const signal = await signalFor({
      ...withHeader('search=y'),
      ...withRobots('Content-Usage: train-ai=n'),
    });
    assert.match(signal?.evidence ?? '', /sends the header Content-Usage .* search=y$/);
  });

  it('reads each category of the vocabulary, in the order of the vocabulary', async () => {
    const signal = await signalFor(withHeader('search=n, ai-use=y, train-ai=n'));
    assert.match(signal?.evidence ?? '', / train-ai=n, ai-use=y, search=n$/);
  });

  it('reads a rule with a path, with another case and with a comment', async () => {
    for (const line of [
      'Content-Usage: /ai-ok/ train-ai=y',
      'content-usage:train-ai=y',
      '  CONTENT-USAGE :   train-ai=y   # for each crawler',
      'Content-Usage: /a/*.html$\ttrain-ai=y',
    ]) {
      const signal = await signalFor(withRobots(line));
      assert.match(signal?.evidence ?? '', / train-ai=y$/, line);
    }
  });

  it('reads the rule that states a preference when another rule states none', async () => {
    const signal = await signalFor(
      withRobots('Content-Usage: /private/ unknown=y', 'Content-Usage: search=n'),
    );
    assert.match(signal?.evidence ?? '', / search=n$/);
  });

  it('ignores a parameter and a label that the vocabulary does not have', async () => {
    const signal = await signalFor(withHeader('bots=n, train-ai;allow=n, train-ai=y;why="x"'));
    assert.match(signal?.evidence ?? '', /preferences train-ai=y$/);
  });

  it('uses the last value of a label, as a structured field dictionary does', async () => {
    assert.match((await signalFor(withHeader('train-ai=n, train-ai=y')))?.evidence ?? '', /=y$/);
    // The example of the vocabulary draft where each preference is unknown.
    assert.equal(
      await signalFor(withHeader('train-ai=y, train-ai, search=n, search="n"')),
      undefined,
    );
  });

  it('does not count a value that states no preference', async () => {
    for (const value of [
      'train-ai',
      'train-ai=yes',
      'train-ai="n"',
      'train-ai=?1',
      'train-ai;has;parameters="?";',
      'bots=n',
      'y',
      '',
    ]) {
      assert.equal(await signalFor(withHeader(value)), undefined, value);
    }
  });

  it('does not count a dictionary that does not parse', async () => {
    for (const value of ['Train-AI=n, search=n', 'search=n,, train-ai=n', 'train-ai=n search=n']) {
      assert.equal(await signalFor(withHeader(value)), undefined, value);
    }
  });

  it('does not count robots.txt text that is no Content-Usage rule', async () => {
    for (const line of [
      '# Content-Usage: train-ai=n',
      'Content-Signal: ai-train=no, search=yes',
      'Disallow: /content-usage: train-ai=n',
      'Content-Usage: /only-a-path/',
      'Content-Usage:',
      'X-Content-Usage: train-ai=n',
    ]) {
      assert.equal(await signalFor(withRobots(line)), undefined, line);
    }
  });

  it('does not read a robots.txt that the site does not have', async () => {
    const signal = await signalFor({
      '/robots.txt': { status: 404, chunks: ['Content-Usage: train-ai=n'] },
    });
    assert.equal(signal, undefined);
  });

  it('adds one emerging point', async () => {
    const routes: Routes = {
      '/': { headers: { 'content-type': 'text/html' }, chunks: [RICH_HOME] },
    };
    const without = await scanRoutes(SITE, routes, { uaProbes: false });
    const stated = await scanRoutes(
      SITE,
      { ...routes, ...withHeader('ai-use=n') },
      { uaProbes: false },
    );
    assert.equal(stated.buckets.emerging.points, without.buckets.emerging.points + 1);
    assert.equal(stated.score, without.score + 1);
  });
});
