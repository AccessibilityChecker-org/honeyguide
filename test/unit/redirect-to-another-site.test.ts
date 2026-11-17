/**
 * A homepage can redirect to another site. A consent or login page that
 * returns to the site is not a page of the site. A product host can lack the
 * trust pages that the typed host has.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import { TargetBlockedError } from '../../src/errors.js';
import type { ReadinessReport } from '../../src/readiness/report.js';
import { originRoutedFetch, requireCheck, scanWithFetch } from '../support/readiness.js';
import type { Routes } from '../support/readiness.js';

const SITE = 'https://s.example';
const OTHER = 'https://open.other.example';

const html = (body: string): { headers: Record<string, string>; chunks: string[] } => ({
  headers: { 'content-type': 'text/html' },
  chunks: [body],
});
const redirect = (location: string): { status: number; headers: Record<string, string> } => ({
  status: 302,
  headers: { location },
});

const COPY = 'Readable copy for an agent. '.repeat(30);
const page = (title: string): string =>
  `<html lang="en"><head><title>${title}</title></head>` +
  `<body><main><h1>${title}</h1><p>${title} ${COPY}</p></main></body></html>`;

const scan = async (
  site: string,
  sites: Readonly<Record<string, Routes>>,
): Promise<{ report: ReadinessReport; requests: readonly string[] }> => {
  const routed = originRoutedFetch(sites);
  const report = await scanWithFetch(site, routed.fetch, { uaProbes: false });
  return { report, requests: routed.requests };
};

describe('redirect to another site: a consent or login page that returns to the site', () => {
  const gate = 'https://consent.vendor.example';
  const rejection = async (
    site: string,
    sites: Readonly<Record<string, Routes>>,
  ): Promise<{ error: unknown; requests: readonly string[] }> => {
    const routed = originRoutedFetch(sites);
    const error: unknown = await scanWithFetch(site, routed.fetch, { uaProbes: false }).then(
      () => null,
      (reason: unknown) => reason,
    );
    return { error, requests: routed.requests };
  };

  it('gives no report and sends no request after the homepage', async () => {
    const callback = encodeURIComponent(`${SITE}/privacygate-confirm?redirectUri=%2F`);
    const landing = `${gate}/consent?siteKey=k1&callbackUrl=${callback}&isLoggedIn=false`;
    const { error, requests } = await rejection(SITE, {
      [SITE]: { '/': redirect(landing) },
      [gate]: { '/consent': html(page('Consent')) },
    });

    assert.ok(error instanceof TargetBlockedError, String(error));
    assert.match(error.message, /could not scan https:\/\/s\.example/);
    assert.match(error.message, /consent\.vendor\.example/);
    assert.deepEqual(error.details, {
      origin: SITE,
      kind: 'gate',
      host: 'consent.vendor.example',
    });
    assert.equal(error.code, 'TARGET_BLOCKED');
    assert.deepEqual(
      { access: error.access, status: error.status, vendor: error.vendor },
      { access: 'challenged', status: 200, vendor: null },
    );
    assert.deepEqual(requests, [SITE, landing]);
  });

  it('knows a gate that returns to a host on the redirect path', async () => {
    const mail = 'https://mail.s.example';
    const landing = `${gate}/signin?continue=${mail}/u/0/&service=mail`;
    const { error, requests } = await rejection(SITE, {
      [SITE]: { '/': redirect(`${mail}/`) },
      [mail]: { '/': redirect(landing) },
      [gate]: { '/signin': html(page('Sign in')) },
    });

    assert.ok(error instanceof TargetBlockedError, String(error));
    assert.deepEqual(requests, [SITE, `${mail}/`, landing]);
  });

  it('knows a gate that returns to the www host of the site', async () => {
    const landing = `${gate}/consent?callbackUrl=${encodeURIComponent('https://www.s.example/ok')}`;
    const { error } = await rejection(SITE, {
      [SITE]: { '/': redirect(landing) },
      [gate]: { '/consent': html(page('Consent')) },
    });
    assert.ok(error instanceof TargetBlockedError, String(error));
  });

  for (const [name, query] of [
    ['a campaign label that names the site', '?utm_source=s.example&source=s_redirect'],
    ['a URL of a third site', `?next=${encodeURIComponent('https://third.example/')}`],
    ['a URL with another scheme', `?app=${encodeURIComponent('ftp://s.example/')}`],
    ['a URL of the final host', `?next=${encodeURIComponent(`${OTHER}/home`)}`],
  ] as const) {
    it(`scans the other site when the final URL carries ${name}`, async () => {
      const { report } = await scan(SITE, {
        [SITE]: { '/': redirect(`${OTHER}/${query}`) },
        [OTHER]: { '/': html(page('Player')) },
      });
      assert.equal(report.finalUrl, `${OTHER}/${query}`);
    });
  }

  it('scans the site when the redirect passes another site and comes back', async () => {
    const landing = `${SITE}/home?checked=${encodeURIComponent(`${OTHER}/cookie-check`)}`;
    const { report } = await scan(SITE, {
      [SITE]: { '/': redirect(`${OTHER}/cookie-check`), '/home': html(page('Home')) },
      [OTHER]: { '/cookie-check': redirect(landing) },
    });
    assert.equal(report.finalUrl, landing);
  });

  it('scans a login page on the www host of the site', async () => {
    const www = 'https://www.s.example';
    const landing = `${www}/login?next=${encodeURIComponent(`${SITE}/`)}`;
    const { report } = await scan(SITE, {
      [SITE]: { '/': redirect(landing) },
      [www]: { '/login': html(page('Sign in')) },
    });
    assert.equal(report.finalUrl, landing);
  });
});

describe('redirect to another site: the trust pages', () => {
  const PRIVACY_ONLY =
    /own for: privacy \(\S+\)\. It found no page for: about \([^)]+\), contact \([^)]+\)$/;
  const sites = {
    [SITE]: {
      '/': redirect(`${OTHER}/`),
      '/privacy': html(page('Privacy')),
      '/contact-us': html(page('Contact')),
      '/robots.txt': {
        headers: { 'content-type': 'text/plain' },
        chunks: ['User-agent: *\nDisallow: /\n'],
      },
    },
    [OTHER]: { '/': html(page('Player')), '/about': html(page('About')) },
  };

  it('asks the final host first, and the typed host only for a page that did not answer', async () => {
    const { report, requests } = await scan(SITE, sites);
    const trust = requireCheck(report, 'trust-pages');
    assert.equal(trust.status, 'pass', trust.evidence);
    const asked = (name: string): string[] =>
      requests.filter((url) => new URL(url).pathname.startsWith(`/${name}`));
    assert.deepEqual(asked('about'), [`${OTHER}/about`]);
    assert.deepEqual(asked('privacy'), [
      `${OTHER}/privacy`,
      `${OTHER}/privacy-policy`,
      `${SITE}/privacy`,
    ]);
    assert.deepEqual(asked('contact'), [
      `${OTHER}/contact`,
      `${OTHER}/contact-us`,
      `${SITE}/contact`,
      `${SITE}/contact-us`,
    ]);
  });

  it('sends no other request to the typed host, except the missing path', async () => {
    const { report, requests } = await scan(SITE, sites);
    assert.deepEqual(
      requests
        .filter((url) => new URL(url).origin === SITE && !/privacy|contact/.test(url))
        .map((url) => url.replace(/probe-.*/, 'probe')),
      [SITE, `${SITE}/honeyguide-probe`],
    );
    // The final host has no robots.txt, and the rules of the typed host do not count.
    assert.equal(requireCheck(report, 'ai-crawler-access').status, 'partial');
  });

  it('fails when no host has a trust page, after 6 more requests', async () => {
    const { report, requests } = await scan(SITE, {
      [SITE]: { '/': redirect(`${OTHER}/`) },
      [OTHER]: { '/': html(page('Player')) },
    });
    assert.equal(requireCheck(report, 'trust-pages').status, 'fail');
    assert.equal(requests.filter((url) => new URL(url).origin === SITE).length, 7);
  });

  it('does not count the page that the typed host gives for each missing path', async () => {
    const named: Routes = { '/': redirect(`${OTHER}/`), '/privacy': html(page('Privacy')) };
    const softSite = new Proxy(named, {
      get: (routes, path: string) => routes[path] ?? html(page('Page not found')),
    });
    const { report, requests } = await scan(SITE, {
      [SITE]: softSite,
      [OTHER]: { '/': html(page('Player')) },
    });

    const trust = requireCheck(report, 'trust-pages');
    assert.match(trust.evidence, PRIVACY_ONLY);
    const probes = requests.filter((url) => url.includes('/honeyguide-probe-'));
    assert.deepEqual(
      probes.map((url) => new URL(url).origin),
      [OTHER, SITE],
    );
  });

  it('leaves the trust pages of the typed host unmeasured when its missing-path probe gets no answer', async () => {
    // The verdict compares each page of the typed host with that probe. Without
    // an answer to the probe, a page can be the 404 page of the host.
    const named: Routes = {
      '/': redirect(`${OTHER}/`),
      '/privacy': html(page('Privacy')),
      '/contact-us': html(page('Contact')),
    };
    const limitedProbe = new Proxy(named, {
      get: (routes, path: string) =>
        path.startsWith('/honeyguide-probe-') ? { status: 429 } : routes[path],
    });
    const { report } = await scan(SITE, {
      [SITE]: limitedProbe,
      [OTHER]: { '/': html(page('Player')) },
    });

    const trust = requireCheck(report, 'trust-pages');
    assert.equal(trust.status, 'na');
    assert.equal(trust.unmeasured, true);
    assert.match(trust.evidence, /rate limited \(HTTP 429\)/);
  });

  it('does not count a page of the typed host that redirects to another site', async () => {
    const third = 'https://help.third.example';
    const { report, requests } = await scan(SITE, {
      [SITE]: {
        '/': redirect(`${OTHER}/`),
        '/about': redirect(`${OTHER}/store`),
        '/contact': redirect(`${third}/contact`),
        '/privacy': redirect('https://www.s.example/legal'),
      },
      'https://www.s.example': { '/legal': html(page('Privacy')) },
      [OTHER]: { '/': html(page('Player')), '/store': html(page('Store')) },
      [third]: { '/contact': html(page('Contact')) },
    });
    const trust = requireCheck(report, 'trust-pages');
    assert.match(trust.evidence, PRIVACY_ONLY);
    assert.ok(requests.some((url) => url.includes(`${SITE}/honeyguide-probe-`)));
  });

  it('asks the typed host for no missing path when no trust page came from it', async () => {
    const { requests } = await scan(SITE, {
      [SITE]: { '/': redirect(`${OTHER}/`), '/about': redirect(`${OTHER}/store`) },
      [OTHER]: {
        '/': html(page('Player')),
        '/store': html(page('Store')),
        '/privacy': html(page('Privacy')),
      },
    });
    assert.deepEqual(
      requests
        .filter((url) => url.includes('/honeyguide-probe-'))
        .map((url) => new URL(url).origin),
      [OTHER],
    );
  });

  it('asks the typed host when the final host answers the path with a page without content', async () => {
    const { report, requests } = await scan(SITE, {
      [SITE]: { '/': redirect(`${OTHER}/`), '/privacy': html(page('Privacy')) },
      [OTHER]: {
        '/': html(page('Player')),
        '/privacy': html('<html lang="en"><body><main><p>Soon.</p></main></body></html>'),
      },
    });
    assert.match(requireCheck(report, 'trust-pages').evidence, PRIVACY_ONLY);
    assert.ok(requests.includes(`${SITE}/privacy`), requests.join('\n'));
  });

  it('does not ask the typed host for a page that the final homepage links to', async () => {
    const home =
      '<html lang="en"><head><title>Player</title></head><body><main><h1>Player</h1>' +
      `<p>${COPY}</p><a href="/company/about">About us</a></main></body></html>`;
    const { report, requests } = await scan(SITE, {
      [SITE]: { '/': redirect(`${OTHER}/`), '/about': html(page('Old about')) },
      [OTHER]: { '/': html(home), '/company/about': html(page('About')) },
    });
    assert.match(
      requireCheck(report, 'trust-pages').evidence,
      /own for: about \(\S+\)\. It found no page for: contact \([^)]+\), privacy \([^)]+\)$/,
    );
    assert.deepEqual(
      requests.filter((url) => new URL(url).pathname.endsWith('/about')),
      [`${OTHER}/company/about`],
    );
  });

  it('asks the typed host for nothing after a redirect to www', async () => {
    const www = 'https://www.s.example';
    const { requests } = await scan(SITE, {
      [SITE]: { '/': redirect(`${www}/`), '/contact': html(page('Contact')) },
      [www]: { '/': html(page('Site')), '/privacy': html(page('Privacy')) },
    });
    assert.deepEqual(
      requests.filter((url) => new URL(url).origin === SITE),
      [SITE],
    );
  });
});
