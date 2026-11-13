/**
 * A homepage can redirect to a locale path, to `www`, to HTTPS or to a country
 * domain. The report names the URL where the scan landed, and the scan reads
 * the site from that place.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import type { ReadinessReport } from '../../src/readiness/types.js';
import { originRoutedFetch, requireCheck, scanWithFetch } from '../support/readiness.js';
import type { Routes } from '../support/readiness.js';

const APEX = 'https://s.example';
const WWW = 'https://www.s.example';

const html = (body: string): { headers: Record<string, string>; chunks: string[] } => ({
  headers: { 'content-type': 'text/html' },
  chunks: [body],
});
const text = (body: string): { headers: Record<string, string>; chunks: string[] } => ({
  headers: { 'content-type': 'text/plain' },
  chunks: [body],
});
const redirect = (location: string): { status: number; headers: Record<string, string> } => ({
  status: 302,
  headers: { location },
});

const COPY = 'Readable copy for an agent. '.repeat(30);
const page = (title: string, links = ''): string =>
  `<html lang="en"><head><title>${title}</title><meta name="description" content="${title} for agents"></head>` +
  `<body><main><h1>${title}</h1><p>${COPY}</p>${links}</main></body></html>`;

interface Scan {
  readonly report: ReadinessReport;
  readonly requests: readonly string[];
}

const scan = async (
  site: string,
  sites: Readonly<Record<string, Routes>>,
  options: { uaProbes?: boolean; probe?: boolean } = {},
): Promise<Scan> => {
  const routed = originRoutedFetch(sites);
  const report = await scanWithFetch(site, routed.fetch, { uaProbes: false, ...options });
  return { report, requests: routed.requests };
};

const originsOf = (requests: readonly string[], path: string): string[] =>
  requests.filter((url) => new URL(url).pathname === path).map((url) => new URL(url).origin);

const LOCATION_WARNING = 'can depend on the location of the scanner';

describe('final URL: a homepage that redirects to a locale path', () => {
  const sites = {
    [APEX]: {
      '/': redirect('/en-us/'),
      '/en-us/': html(page('Shop', '<a href="guide">Guide</a><a href="/en-us/stores">Stores</a>')),
      '/#md': redirect('/en-us/'),
      '/en-us/guide': html(page('Guide')),
      '/en-us/stores': html(page('Stores')),
      '/guide': { status: 404, chunks: ['not found'] },
    },
  };

  it('reports the URL where the scan landed', async () => {
    const { report } = await scan(APEX, sites);
    assert.equal(report.site, APEX);
    assert.equal(report.finalUrl, `${APEX}/en-us/`);
  });

  it('grades the content checks on the page behind the redirect', async () => {
    const { report } = await scan(APEX, sites);
    assert.equal(requireCheck(report, 'server-rendered-content').status, 'pass');
    assert.equal(requireCheck(report, 'heading-hierarchy').status, 'pass');
  });

  it('resolves a relative link against the final URL', async () => {
    const { report, requests } = await scan(APEX, sites);
    assert.ok(requests.includes(`${APEX}/en-us/guide`), requests.join('\n'));
    assert.ok(!requests.includes(`${APEX}/guide`), requests.join('\n'));
    const check = requireCheck(report, 'interior-pages-render');
    assert.equal(check.status, 'pass', check.evidence);
  });

  it('requests the Markdown variant of the final URL', async () => {
    const { requests } = await scan(APEX, sites);
    // The homepage request and its redirect hop, then the Markdown variant with no hop.
    assert.deepEqual(originsOf(requests, '/'), [APEX]);
    assert.equal(requests.filter((url) => url === `${APEX}/en-us/`).length, 2);
  });

  it('warns that the redirect can depend on the location of the scanner', async () => {
    const { report } = await scan(APEX, sites);
    const warning = report.warnings.find((line) => line.includes(LOCATION_WARNING));
    assert.ok(warning?.includes(`${APEX}/en-us/`), report.warnings.join('\n'));
  });
});

describe('final URL: a homepage that redirects from the apex to www', () => {
  const llms = `# Site\n\n> A site for agents.\n\n## Docs\n\n- [Docs](${WWW}/docs): the docs\n`;
  const sites = {
    [APEX]: { '/': redirect(`${WWW}/`) },
    [WWW]: {
      '/': html(page('Site', '<a href="/guide">Guide</a>')),
      '/guide': html(page('Guide')),
      '/docs': html(page('Docs')),
      '/llms.txt': text(llms),
      '/about': html(page('About')),
      '/openapi.json': {
        headers: { 'content-type': 'application/json' },
        chunks: [
          JSON.stringify({ openapi: '3.1.0', info: { title: 'API', version: '1' }, paths: {} }),
        ],
      },
      '/api/*': {
        status: 404,
        headers: { 'content-type': 'application/json' },
        chunks: ['{"error":"not found"}'],
      },
    },
  };

  it('reports the www URL and no location warning', async () => {
    const { report } = await scan(APEX, sites);
    assert.equal(report.finalUrl, `${WWW}/`);
    assert.deepEqual(
      report.warnings.filter((line) => line.includes(LOCATION_WARNING)),
      [],
    );
  });

  it('sends every request after the homepage to www', async () => {
    const { requests } = await scan(APEX, sites);
    assert.deepEqual(
      requests.filter((url) => new URL(url).origin === APEX),
      [APEX],
      requests.join('\n'),
    );
  });

  it('reads llms.txt on www and follows its links there', async () => {
    const { report, requests } = await scan(APEX, sites);
    const quality = requireCheck(report, 'llms-quality');
    assert.equal(quality.status, 'pass', quality.evidence);
    assert.deepEqual(originsOf(requests, '/llms.txt'), [WWW]);
    assert.ok(requests.includes(`${WWW}/docs`), requests.join('\n'));
  });

  it('samples a link to the typed host and a link to www, and no link to another site', async () => {
    const links =
      `<a href="${APEX}/old">Old</a><a href="${WWW}/new">New</a>` +
      '<a href="https://other.example/away">Away</a>';
    const { requests } = await scan(APEX, {
      [APEX]: { '/': redirect(`${WWW}/`), '/old': html(page('Old')) },
      [WWW]: { '/': html(page('Site', links)), '/new': html(page('New')) },
    });
    assert.ok(requests.includes(`${APEX}/old`), requests.join('\n'));
    assert.ok(requests.includes(`${WWW}/new`), requests.join('\n'));
    assert.ok(
      !requests.some((url) => url.startsWith('https://other.example')),
      requests.join('\n'),
    );
  });

  it('removes only a leading "www." when it compares two hosts', async () => {
    const typed = 'https://www.a-www.s.example';
    const landed = 'https://a-www.s.example';
    const { report, requests } = await scan(
      typed,
      { [typed]: { '/': redirect(`${landed}/`) }, [landed]: { '/': html(page('Site')) } },
      { probe: true },
    );
    assert.deepEqual(
      report.warnings.filter((line) => line.includes(LOCATION_WARNING)),
      [],
    );
    assert.ok(requests.includes('https://mcp.a-www.s.example'), requests.join('\n'));
  });

  it('sends the API error probe to www', async () => {
    const { report, requests } = await scan(APEX, sites);
    const apiProbes = requests.filter((url) => url.includes('/api/honeyguide-missing-'));
    assert.deepEqual(
      apiProbes.map((url) => new URL(url).origin),
      [WWW],
    );
    assert.equal(requireCheck(report, 'json-error-responses').status, 'pass');
  });

  it('derives the MCP probe endpoints from www', async () => {
    const { requests } = await scan(APEX, sites, { probe: true });
    assert.deepEqual([...new Set(originsOf(requests, '/mcp'))], [WWW]);
    assert.deepEqual([...new Set(originsOf(requests, '/api/mcp'))], [WWW]);
    assert.ok(!requests.some((url) => url.startsWith('https://mcp.www.')), requests.join('\n'));
    assert.ok(requests.includes('https://mcp.s.example'), requests.join('\n'));
  });

  it('keeps the AI user-agent probes on the typed URL, through the redirect', async () => {
    const { requests } = await scan(APEX, sites, { uaProbes: true });
    assert.equal(requests.filter((url) => url === APEX).length, 4, requests.join('\n'));
  });
});

describe('final URL: a homepage that redirects to a country domain', () => {
  const country = 'https://s-example.nl';
  const sites = {
    [APEX]: { '/': redirect(`${country}/`), '/llms.txt': text('# Wrong site\n') },
    [country]: { '/': html(page('Winkel')), '/llms.txt': text('# Winkel\n\n> Nederlands.\n') },
  };

  it('reports the country URL, reads llms.txt there and warns about the location', async () => {
    const { report, requests } = await scan(APEX, sites);
    assert.equal(report.finalUrl, `${country}/`);
    assert.deepEqual(originsOf(requests, '/llms.txt'), [country]);
    assert.ok(
      report.warnings.some((line) => line.includes(LOCATION_WARNING)),
      report.warnings.join('\n'),
    );
  });
});

describe('final URL: a homepage that redirects from HTTP to HTTPS', () => {
  const plain = 'http://s.example';
  const sites = {
    [plain]: { '/': redirect(`${APEX}/`) },
    [APEX]: { '/': html(page('Site')), '/llms.txt': text('# Site\n\n> A site.\n') },
  };

  it('reports the HTTPS URL and sends every later request over HTTPS', async () => {
    const { report, requests } = await scan(plain, sites);
    assert.equal(report.finalUrl, `${APEX}/`);
    assert.deepEqual(
      requests.filter((url) => url.startsWith('http:')),
      [plain],
      requests.join('\n'),
    );
    assert.deepEqual(
      report.warnings.filter((line) => line.includes(LOCATION_WARNING)),
      [],
    );
  });
});

describe('final URL: a homepage without a redirect', () => {
  const sites = {
    [APEX]: {
      '/': html(page('Site', '<a href="guide">Guide</a>')),
      '/guide': html(page('Guide')),
    },
  };

  it('reports the homepage URL, sends every request to the typed origin and warns of nothing', async () => {
    const { report, requests } = await scan(APEX, sites);
    assert.equal(report.finalUrl, `${APEX}/`);
    assert.deepEqual([...new Set(requests.map((url) => new URL(url).origin))], [APEX]);
    assert.ok(requests.includes(`${APEX}/guide`), requests.join('\n'));
    assert.deepEqual(
      report.warnings.filter((line) => line.includes(LOCATION_WARNING)),
      [],
    );
  });
});
