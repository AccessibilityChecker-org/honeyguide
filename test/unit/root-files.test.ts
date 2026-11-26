/**
 * robots.txt, the sitemap and the soft-404 probe come from the host where the
 * homepage lands. A crawler that follows a redirect from the apex to `www`
 * reads the files on `www`, so the scan reads those files too.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import type { ReadinessReport } from '../../src/readiness/types.js';
import { originRoutedFetch, requireCheck, scanWithFetch } from '../support/readiness.js';
import type { Routes } from '../support/readiness.js';
import { fetchWith } from '../support/net.js';

const APEX = 'https://s.example';
const WWW = 'https://www.s.example';

const HOME = {
  headers: { 'content-type': 'text/html' },
  chunks: [
    `<html lang="en"><head><title>Site</title></head><body><main><h1>Site</h1><p>${'Copy. '.repeat(60)}</p></main></body></html>`,
  ],
};
const PAGE = {
  headers: { 'content-type': 'text/html' },
  chunks: ['<html lang="en"><head><title>One</title></head><body><h1>One</h1></body></html>'],
};
const text = (body: string): { headers: Record<string, string>; chunks: string[] } => ({
  headers: { 'content-type': 'text/plain' },
  chunks: [body],
});
const sitemapOf = (url: string): { headers: Record<string, string>; chunks: string[] } => ({
  headers: { 'content-type': 'application/xml' },
  chunks: [
    `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>${url}</loc></url></urlset>`,
  ],
});

/** The apex answers robots.txt itself, without a `Sitemap:` line and with every AI agent blocked. */
const APEX_ROUTES: Routes = {
  '/': { status: 301, headers: { location: `${WWW}/` } },
  '/robots.txt': text('User-agent: *\nDisallow: /\n'),
};

const WWW_ROUTES: Routes = {
  '/': HOME,
  '/robots.txt': text(
    `User-agent: *\nAllow: /\nContent-Signal: search=yes\nSitemap: ${WWW}/sitemap.xml\n`,
  ),
  '/sitemap.xml': sitemapOf(`${WWW}/one`),
  '/one': PAGE,
};

interface Scan {
  readonly report: ReadinessReport;
  readonly requests: readonly string[];
}

const scan = async (site: string, sites: Readonly<Record<string, Routes>>): Promise<Scan> => {
  const routed = originRoutedFetch(sites);
  const report = await scanWithFetch(site, routed.fetch, { uaProbes: false });
  return { report, requests: routed.requests };
};

const count = (requests: readonly string[], url: string): number =>
  requests.filter((request) => request === url).length;

describe('root files: a homepage that redirects from the apex to www', () => {
  it('passes the sitemap check with the Sitemap: line that only www declares', async () => {
    const { report } = await scan(APEX, { [APEX]: APEX_ROUTES, [WWW]: WWW_ROUTES });
    const check = requireCheck(report, 'sitemap');
    assert.equal(check.status, 'pass', check.evidence);
    assert.equal(
      check.evidence,
      `declared in www.s.example/robots.txt: ${WWW}/sitemap.xml, 1 of 1 sampled URLs answer`,
    );
  });

  it('requests each root file once, on www, and none on the apex', async () => {
    const { requests } = await scan(APEX, { [APEX]: APEX_ROUTES, [WWW]: WWW_ROUTES });
    assert.equal(count(requests, `${WWW}/robots.txt`), 1, requests.join('\n'));
    assert.equal(count(requests, `${WWW}/sitemap.xml`), 1, requests.join('\n'));
    assert.equal(count(requests, `${APEX}/robots.txt`), 0, requests.join('\n'));
    assert.equal(count(requests, `${APEX}/sitemap.xml`), 0, requests.join('\n'));
    const probes = requests.filter((url) => url.includes('/honeyguide-probe-'));
    assert.deepEqual(
      probes.map((url) => new URL(url).origin),
      [WWW],
    );
  });

  it('grades the robots.txt rules on www and names that host', async () => {
    const { report } = await scan(APEX, { [APEX]: APEX_ROUTES, [WWW]: WWW_ROUTES });
    const check = requireCheck(report, 'ai-crawler-access');
    assert.equal(check.status, 'pass', check.evidence);
    assert.match(check.evidence, /^https:\/\/www\.s\.example\/robots\.txt blocks none /);
    const signals = report.buckets.emerging.signals.map((signal) => signal.id);
    assert.ok(signals.includes('content-signals'), signals.join(', '));
  });

  it('grades the soft-404 probe on www and names that host', async () => {
    const routed = originRoutedFetch({ [APEX]: APEX_ROUTES, [WWW]: WWW_ROUTES });
    // The apex answers an unknown path with 200, www with 403.
    const probing = fetchWith(async (input: string, init: RequestInit) => {
      if (!input.includes('/honeyguide-probe-')) return routed.fetch(input, init);
      return new Response('unknown', { status: input.startsWith(WWW) ? 403 : 200 });
    });
    const report = await scanWithFetch(APEX, probing, { uaProbes: false });
    const check = requireCheck(report, 'agent-friendly-404');
    assert.equal(check.status, 'partial', check.evidence);
    assert.match(
      check.evidence,
      /^https:\/\/www\.s\.example\/honeyguide-probe-\w+, a path that does not exist, answered HTTP 403$/,
    );
  });

  it('names the www host when www declares no sitemap', async () => {
    const { report } = await scan(APEX, {
      [APEX]: APEX_ROUTES,
      [WWW]: { '/': HOME, '/robots.txt': text('User-agent: *\nAllow: /\n') },
    });
    const check = requireCheck(report, 'sitemap');
    assert.equal(check.status, 'fail', check.evidence);
    assert.match(check.evidence, /^no Sitemap: line in www\.s\.example\/robots\.txt: /);
  });

  it('reads a relative Sitemap: line on www', async () => {
    const { report } = await scan(APEX, {
      [APEX]: APEX_ROUTES,
      [WWW]: { ...WWW_ROUTES, '/robots.txt': text('User-agent: *\nSitemap: /sitemap.xml\n') },
    });
    const check = requireCheck(report, 'sitemap');
    assert.equal(check.status, 'pass', check.evidence);
  });

  it('falls back to /sitemap.xml on www', async () => {
    const { report } = await scan(APEX, {
      [APEX]: APEX_ROUTES,
      [WWW]: { ...WWW_ROUTES, '/robots.txt': text('User-agent: *\nAllow: /\n') },
    });
    const check = requireCheck(report, 'sitemap');
    assert.equal(check.status, 'partial', check.evidence);
  });
});

describe('root files: a homepage without a redirect to another host', () => {
  const routes: Routes = {
    '/': HOME,
    '/robots.txt': text(`User-agent: *\nAllow: /\nSitemap: ${APEX}/sitemap.xml\n`),
    '/sitemap.xml': sitemapOf(`${APEX}/one`),
    '/one': PAGE,
  };

  it('reads the root files on the typed origin and does not name the host', async () => {
    const { report, requests } = await scan(APEX, { [APEX]: routes });
    assert.equal(count(requests, `${APEX}/robots.txt`), 1);
    assert.equal(count(requests, `${APEX}/sitemap.xml`), 1);
    assert.equal(
      requireCheck(report, 'sitemap').evidence,
      `declared in robots.txt: ${APEX}/sitemap.xml, 1 of 1 sampled URLs answer`,
    );
    assert.match(
      requireCheck(report, 'ai-crawler-access').evidence,
      /^https:\/\/s\.example\/robots\.txt blocks none /,
    );
    assert.match(
      requireCheck(report, 'agent-friendly-404').evidence,
      /^https:\/\/s\.example\/honeyguide-probe-\w+, a path that does not exist, answered HTTP 404$/,
    );
  });

  it('does not name the host after a redirect from http to https on the same host', async () => {
    const { report, requests } = await scan('http://s.example', {
      'http://s.example': { '/': { status: 301, headers: { location: `${APEX}/` } } },
      [APEX]: routes,
    });
    assert.equal(requireCheck(report, 'sitemap').status, 'pass');
    assert.match(requireCheck(report, 'sitemap').evidence, /^declared in robots\.txt: /);
    assert.equal(count(requests, 'http://s.example/robots.txt'), 0, requests.join('\n'));
  });
});
