/**
 * Results that a scan of the site list showed to be false. Each test holds the
 * part of the real response that caused the result.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import type { ReadinessReport } from '../../src/readiness/report.js';
import type { Routes } from '../support/readiness.js';
import { requireCheck, scanRoutes } from '../support/readiness.js';

const HTML = { 'content-type': 'text/html' };

const page = (head: string, body: string): string =>
  `<html lang="en"><head><title>Example</title>${head}</head><body><main><h1>Example</h1>
  <p>${'Information for visitors of this site. '.repeat(30)}</p>${body}</main></body></html>`;

const jsonLd = (node: object): string =>
  `<script type="application/ld+json">${JSON.stringify({ '@context': 'https://schema.org', ...node })}</script>`;

const scan = (site: string, routes: Routes): Promise<ReadinessReport> =>
  scanRoutes(site, routes, { uaProbes: false });

const scanHome = (html: string): Promise<ReadinessReport> =>
  scan('https://site.example', { '/': { headers: HTML, chunks: [html] } });

const API_CHECKS = ['openapi-spec', 'oauth-discovery', 'scoped-permissions'];

const apiStatuses = (report: ReadinessReport): string[] =>
  API_CHECKS.map((id) => requireCheck(report, id).status);

describe('site list: a schema.org subtype of Organization', () => {
  const ministry = jsonLd({
    '@type': 'GovernmentOrganization',
    name: 'Ministry of Examples',
    url: 'https://site.example/',
  });

  it('grades the fields of a GovernmentOrganization node', async () => {
    const check = requireCheck(await scanHome(page(ministry, '')), 'org-schema-completeness');
    assert.equal(check.status, 'partial');
    assert.match(check.evidence, /Missing: contactPoint, address, sameAs$/);
  });

  it('counts a GovernmentOrganization node as the identity type of the page', async () => {
    const check = requireCheck(await scanHome(page(ministry, '')), 'json-ld');
    assert.equal(check.status, 'pass');
  });

  it('does not take a type that is no organization for one', async () => {
    for (const type of ['Person', '']) {
      const node = jsonLd({ '@type': type, name: 'A. Writer' });
      const report = await scanHome(page(node, ''));
      assert.equal(requireCheck(report, 'org-schema-completeness').status, 'fail', type);
      assert.equal(requireCheck(report, 'json-ld').status, 'partial', type);
    }
  });

  it('counts a WebSite node as the identity type of the page, and a WebSiteElement node not', async () => {
    const statusFor = async (type: string): Promise<string> =>
      requireCheck(await scanHome(page(jsonLd({ '@type': type, name: 'Example' }), '')), 'json-ld')
        .status;
    assert.equal(await statusFor('WebSite'), 'pass');
    assert.equal(await statusFor('WebSiteElement'), 'partial');
    assert.equal(await statusFor('MyWebSite'), 'partial');
  });
});

describe('site list: a homepage that answers HTTP 404', () => {
  const PAGE_CHECKS = [
    'meta-robots-indexable',
    'document-metadata',
    'heading-hierarchy',
    'semantic-landmarks',
    'link-text-quality',
    'img-alt-coverage',
    'json-ld',
    'high-value-schema',
    'org-schema-completeness',
    'content-freshness',
  ];
  const notFound = page(
    jsonLd({ '@type': 'Organization', name: 'Example' }),
    '<nav><a href="/docs">Documentation</a></nav><footer><img src="logo.png"></footer>',
  );

  it('says that the scanner did not read the page, and gives no credit for it', async () => {
    const report = await scan('https://site.example', {
      '/': { status: 404, headers: HTML, chunks: [notFound] },
    });
    for (const id of PAGE_CHECKS) {
      const check = requireCheck(report, id);
      assert.equal(check.status, 'fail', id);
      assert.match(check.evidence, /HTTP 404/, id);
      assert.match(check.evidence, /did not read/, id);
    }
  });

  it('grades the same page when it answers HTTP 200', async () => {
    const report = await scanHome(notFound);
    assert.equal(requireCheck(report, 'heading-hierarchy').status, 'pass');
    assert.equal(requireCheck(report, 'meta-robots-indexable').status, 'pass');
    assert.match(requireCheck(report, 'img-alt-coverage').evidence, /0 of 1 images/);
  });
});

describe('site list: a site that is an API', () => {
  it('applies the API checks to a homepage that is a Swagger UI', async () => {
    const swaggerUi = page(
      '',
      '<div id="swagger-ui"></div><script src="./swagger-ui-bundle.js" charset="UTF-8"> </script>',
    );
    assert.deepEqual(apiStatuses(await scanHome(swaggerUi)), ['fail', 'fail', 'fail']);
  });

  it('applies the API checks when the Swagger UI script comes from another host', async () => {
    const cdn = page(
      '',
      '<script src="https://cdn.example/swagger-ui-dist@5/swagger-ui-bundle.min.js?v=5"></script>',
    );
    assert.deepEqual(apiStatuses(await scanHome(cdn)), ['fail', 'fail', 'fail']);
  });

  it('does not apply the API checks for a script that is not Swagger UI', async () => {
    const other = page('', '<script src="/assets/bundle.js"></script><script>start()</script>');
    assert.deepEqual(apiStatuses(await scanHome(other)), ['na', 'na', 'na']);
  });
});

describe('site list: a library that documents its API in llms.txt', () => {
  const llms = (lines: readonly string[]): Routes => ({
    '/': { headers: HTML, chunks: [page('', '')] },
    '/llms.txt': {
      headers: { 'content-type': 'text/plain' },
      chunks: [
        ['# Example library', '', '> A library for user interfaces.', '', ...lines].join('\n'),
      ],
    },
  });

  it('does not apply the API checks for an "API Reference" heading', async () => {
    const report = await scan(
      'https://site.example',
      llms([
        '## API Reference',
        '',
        '#### APIs',
        '- [APIs](https://site.example/reference/apis.md)',
        '#### Client APIs',
        '- [Client APIs](https://site.example/reference/client.md)',
      ]),
    );
    assert.deepEqual(apiStatuses(report), ['na', 'na', 'na']);
  });

  it('applies the API checks when a link in llms.txt goes to an API path', async () => {
    const report = await scan(
      'https://site.example',
      llms(['## API Reference', '', '- [Orders](https://site.example/docs/api/orders)']),
    );
    assert.deepEqual(apiStatuses(report), ['fail', 'fail', 'fail']);
  });
});
