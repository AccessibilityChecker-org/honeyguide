/**
 * The scan reads robots.txt, the sitemap and the soft-404 probe on the host
 * where the homepage lands. The scanned site controls that redirect, so the
 * URL policy must stop a redirect that it refuses before any of those requests
 * go out.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import { UrlRefusedError } from '../../src/errors.js';
import { originRoutedFetch, requireCheck, scanWithFetch } from '../support/readiness.js';
import type { Routes } from '../support/readiness.js';

const SITE = 'https://s.example';

const HOME = {
  headers: { 'content-type': 'text/html' },
  chunks: ['<html lang="en"><head><title>Site</title></head><body><h1>Site</h1></body></html>'],
};

const redirectTo = (location: string): Routes => ({
  '/': { status: 301, headers: { location } },
  '/robots.txt': { headers: { 'content-type': 'text/plain' }, chunks: ['User-agent: *\n'] },
});

describe('root files: a homepage redirect that the URL policy refuses stops the scan', () => {
  const refused: readonly (readonly [string, string, readonly string[] | undefined])[] = [
    ['a private address', 'http://10.0.0.5', undefined],
    ['localhost', 'http://localhost:8080', undefined],
    ['a host outside allowedHosts', 'https://other.example', ['s.example']],
  ];

  for (const [name, target, allowedHosts] of refused) {
    it(`stops at ${name} and sends no request to it`, async () => {
      const routed = originRoutedFetch({
        [SITE]: redirectTo(`${target}/`),
        [target]: { '/': HOME, '/robots.txt': { chunks: ['User-agent: *\n'] } },
      });
      await assert.rejects(
        scanWithFetch(SITE, routed.fetch, {
          uaProbes: false,
          ...(allowedHosts === undefined ? {} : { allowedHosts }),
        }),
        UrlRefusedError,
      );
      // The homepage is the only request: nothing goes to the refused host or to the root files.
      assert.deepEqual(routed.requests, [SITE]);
    });
  }
});

describe('root files: a homepage redirect to another site', () => {
  const other = 'https://other.example';
  const sites = {
    [SITE]: redirectTo(`${other}/`),
    [other]: {
      '/': HOME,
      '/robots.txt': {
        headers: { 'content-type': 'text/plain' },
        chunks: ['User-agent: *\nAllow: /\n'],
      },
    },
  };

  it('reads the root files on the other site and names it in the evidence', async () => {
    const routed = originRoutedFetch(sites);
    const report = await scanWithFetch(SITE, routed.fetch, { uaProbes: false });
    assert.ok(routed.requests.includes(`${other}/robots.txt`));
    assert.ok(!routed.requests.includes(`${SITE}/robots.txt`));
    assert.match(requireCheck(report, 'sitemap').evidence, /in other\.example\/robots\.txt/);
  });
});

describe('root files: a sitemap index inside an index', () => {
  const xml = (body: string): Routes[string] => ({
    headers: { 'content-type': 'application/xml' },
    chunks: [`<?xml version="1.0"?>${body}`],
  });
  const index = (...urls: string[]): Routes[string] =>
    xml(
      `<sitemapindex>${urls.map((url) => `<sitemap><loc>${url}</loc></sitemap>`).join('')}</sitemapindex>`,
    );

  it('requests no file of a child index on another host, and follows no redirect to a private address', async () => {
    const inner = 'http://10.0.0.5';
    const routed = originRoutedFetch({
      [SITE]: {
        '/': HOME,
        '/robots.txt': {
          headers: { 'content-type': 'text/plain' },
          chunks: [`User-agent: *\nSitemap: ${SITE}/index.xml\n`],
        },
        '/index.xml': index(`${SITE}/nested.xml`),
        '/nested.xml': index(`${inner}/a.xml`, 'https://other.example/b.xml', `${SITE}/moved.xml`),
        '/moved.xml': { status: 302, headers: { location: `${inner}/c.xml` } },
      },
      [inner]: { '/a.xml': xml('<urlset/>'), '/c.xml': xml('<urlset/>') },
    });
    const report = await scanWithFetch(SITE, routed.fetch, { uaProbes: false });

    assert.ok(routed.requests.includes(`${SITE}/moved.xml`), routed.requests.join('\n'));
    assert.deepEqual(
      routed.requests.filter((url) => new URL(url).origin !== SITE),
      [],
    );
    // The refused redirect is no evidence about the sitemap.
    assert.equal(requireCheck(report, 'sitemap').unmeasured, true);
  });
});
