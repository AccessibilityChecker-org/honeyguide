import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { scanOrigin, scanPage } from '../../index.js';
import type { ReadinessCheck } from '../../report.js';
import { stubResolver } from '../../../../test/support/net.js';
import { GOOD_ROUTES } from '../../../../test/support/fixtures.js';
import type { Route, Routes } from '../../../../test/support/readiness.js';
import {
  requireCheck,
  routedFetch,
  scanRoutes,
  scanWithFetch,
} from '../../../../test/support/readiness.js';

describe('readiness: trust pages behind a shared navigation menu', () => {
  it('tells pages apart by their own content, not the chrome they share', async () => {
    // A long shared nav makes each page look like each other page. Real about, contact and privacy
    // pages must still count.
    const nav = `<nav>${Array.from({ length: 80 }, (_unused, index) => `<a href="/c${index}">Category number ${index} with a long label</a>`).join('')}</nav>`;
    const page = (title: string, copy: string): string =>
      `<html lang="en"><head><title>${title}</title></head><body><header>${nav}</header>` +
      `<main><h1>${title}</h1><p>${copy.repeat(12)}</p></main><footer>${nav}</footer></body></html>`;
    const routes = {
      '/': {
        headers: { 'content-type': 'text/html' },
        chunks: [page('Home', 'Welcome to the shop, browse the catalogue. ')],
      },
      '/about': {
        headers: { 'content-type': 'text/html' },
        chunks: [page('About', 'We have made boots since 1998 in a small workshop. ')],
      },
      '/contact': {
        headers: { 'content-type': 'text/html' },
        chunks: [page('Contact', 'Write to hello at the shop or call the workshop. ')],
      },
      '/privacy': {
        headers: { 'content-type': 'text/html' },
        chunks: [page('Privacy', 'What we store, for how long, and how to ask us to delete it. ')],
      },
    };
    const report = await scanRoutes('https://nav.example', routes, { uaProbes: false });
    const trust = report.checks.find((check) => check.id === 'trust-pages');
    assert.equal(trust?.status, 'pass', trust?.evidence);
  });
});

describe('readiness: trust pages that are nothing but navigation', () => {
  it('does not credit a page whose only content is the shared chrome inside a wrapper', async () => {
    // The chrome is excluded at each depth, not only as a direct child of <body>: with one wrapper
    // div, 276 characters of navigation must not pass the threshold as "real content".
    const nav = `<nav>${Array.from({ length: 18 }, (_unused, index) => `<a href="/c${index}">Category ${index}</a>`).join('')}</nav>`;
    const chromeOnly = `<html lang="en"><head><title>T</title></head><body><div class="wrapper"><header>${nav}</header><footer><p>© Shop</p></footer></div></body></html>`;
    const routes = {
      ...GOOD_ROUTES,
      '/about': { headers: { 'content-type': 'text/html' }, chunks: [chromeOnly] },
      '/contact': { headers: { 'content-type': 'text/html' }, chunks: [chromeOnly] },
      '/privacy': { headers: { 'content-type': 'text/html' }, chunks: [chromeOnly] },
      '/privacy-policy': { headers: { 'content-type': 'text/html' }, chunks: [chromeOnly] },
    };
    const report = await scanRoutes('https://chrome.example', routes, { uaProbes: false });
    const trust = report.checks.find((check) => check.id === 'trust-pages');
    assert.notEqual(trust?.status, 'pass', trust?.evidence);
  });
});

describe('readiness: trust pages that the homepage links to', () => {
  // The shape of MDN: the root redirects to a locale, the about page is below that locale, and the
  // footer links to it. Each fixed root path gives 404.
  const html = { 'content-type': 'text/html' };
  const page = (title: string, body: string): string =>
    `<html lang="en"><head><title>${title}</title></head><body><main><h1>${title}</h1>${body}</main></body></html>`;
  const copy = (text: string): string => `<p>${text.repeat(12)}</p>`;
  const home = (footer: string): string =>
    page('Docs', `${copy('Resources for developers, by developers. ')}<footer>${footer}</footer>`);
  const localeSite = (footer: string): Routes => ({
    '/': { status: 302, headers: { location: '/en-US/' }, chunks: [] },
    '/en-US/': { headers: html, chunks: [home(footer)] },
    '/en-US/about': {
      headers: html,
      chunks: [page('About', copy('We document the open web for everyone who builds it. '))],
    },
    '/en-US/contact': {
      headers: html,
      chunks: [page('Contact', copy('Write to the team through the community forum or by post. '))],
    },
    '/en-US/legal/privacy-notice': {
      headers: html,
      chunks: [page('Privacy notice', copy('What we collect, why, and how long we keep it. '))],
    },
  });
  const trustPage = (title: string): Route => ({
    headers: html,
    chunks: [page(title, copy(`${title} of a small workshop that makes boots. `))],
  });

  const scan = async (
    site: string,
    routes: Routes,
  ): Promise<{ trust: ReadinessCheck; urls: string[] }> => {
    const fetcher = routedFetch(routes);
    const report = await scanWithFetch(site, fetcher.fetch, { uaProbes: false });
    return {
      trust: requireCheck(report, 'trust-pages'),
      urls: fetcher.requests.map((request) => request.url),
    };
  };
  const count = (urls: readonly string[], path: string): number =>
    urls.filter((url) => new URL(url).pathname === path).length;

  it('finds the about and privacy links and the contact page under the locale prefix', async () => {
    const { trust } = await scan(
      'https://docs.example',
      localeSite(
        '<a href="/en-US/about">About</a> <a href="/en-US/legal/privacy-notice">Privacy notice</a>',
      ),
    );
    assert.equal(trust.status, 'pass', trust.evidence);
  });

  it('reports the about page as missing on a site that has none', async () => {
    const routes: Record<string, Route> = {
      ...localeSite('<a href="/en-US/legal/privacy-notice">Privacy notice</a>'),
    };
    delete routes['/en-US/about'];
    const { trust } = await scan('https://docs.example', routes);
    assert.equal(trust.status, 'partial', trust.evidence);
    assert.match(trust.evidence, /It found no page for: about \(\S+ answered HTTP 404\)$/);
  });

  it('follows neither a link to another origin nor a deep article that only says "Privacy"', async () => {
    const routes: Record<string, Route> = {
      ...localeSite(
        '<a href="https://www.other.example/about">About</a> ' +
          '<a href="/en-US/docs/Web/Privacy">Privacy</a>',
      ),
      '/en-US/docs/Web/Privacy': {
        headers: html,
        chunks: [page('Privacy on the web', copy('Browsers limit tracking in several ways. '))],
      },
    };
    delete routes['/en-US/about'];
    delete routes['/en-US/legal/privacy-notice'];
    const { trust, urls } = await scan('https://docs.example', routes);
    assert.ok(!urls.some((url) => url.includes('other.example')), 'left the origin');
    assert.match(
      trust.evidence,
      /It found no page for: about \(\S+ answered HTTP 404\), privacy \(\S+ answered HTTP 404\)$/,
    );
  });

  it('resolves a relative link against the page the homepage landed on', async () => {
    const { trust } = await scan(
      'https://docs.example',
      localeSite('<a href="legal/privacy-notice">Privacy notice</a>'),
    );
    assert.equal(trust.status, 'pass', trust.evidence);
  });

  it('uses the linked page before the fixed root path', async () => {
    const { urls } = await scan('https://plain.example', {
      '/': { headers: html, chunks: [home('<a href="/company/about-us">About us</a>')] },
      '/company/about-us': trustPage('About us'),
      '/about': trustPage('About'),
    });
    assert.equal(count(urls, '/about'), 0, 'the root path was tried although the link answered');
  });

  it('takes a link by its slug alone one level down, or by its text alone', async () => {
    const footers = [
      '<a href="/about_us">Who we are</a> <a href="/contact_us">Get in touch</a> ' +
        '<a href="/privacy-notice">Your data</a>',
      '<a href="/team">About us</a> <a href="/get-in-touch">Contact   us</a> ' +
        '<a href="/legal/data">Privacy statement</a>',
    ];
    for (const footer of footers) {
      const anchors = [...footer.matchAll(/href="([^"]+)">([^<]+)</g)];
      const { trust } = await scan('https://plain.example', {
        '/': { headers: html, chunks: [home(footer)] },
        ...Object.fromEntries(anchors.map(([, path, text]) => [path, trustPage(text ?? '')])),
      });
      assert.equal(trust.status, 'pass', `${footer}: ${trust.evidence}`);
    }
  });

  it('does not take a deeper link on its slug alone, or a link whose name is only part of its text or slug', async () => {
    const links: readonly (readonly [string, string])[] = [
      ['/blog/privacy', 'Why privacy matters'],
      ['/cookies', 'About cookies'],
      ['/blog/what-we-care-about', 'What we care about'],
      ['/blog/stay-in-contact', 'Stay in contact'],
      ['/blog/your-privacy', 'Your privacy'],
      ['/sales', 'Contact sales'],
      ['/cookie-choices', 'Privacy choices'],
      ['/about-cookies', 'Cookies'],
      ['/faq-about', 'FAQ'],
      ['/contact-sales', 'Sales'],
      ['/sales-contact', 'Talk to sales'],
      ['/privacy-settings', 'Settings'],
      ['/cookie-privacy', 'Cookie use'],
    ];
    const footer = links.map(([path, text]) => `<a href="${path}">${text}</a>`).join(' ');
    const { trust } = await scan('https://plain.example', {
      '/': { headers: html, chunks: [home(footer)] },
      ...Object.fromEntries(links.map(([path, text]) => [path, trustPage(text)])),
    });
    assert.equal(trust.status, 'fail', trust.evidence);
  });

  it('treats a first path segment as a locale only when the page language agrees', async () => {
    // "my" is not the language of the page; "enterprise" and "garden" only
    // start or end with the code of that language.
    for (const prefix of ['/my/', '/enterprise/', '/garden/']) {
      const { urls } = await scan('https://plain.example', {
        '/': { status: 302, headers: { location: prefix }, chunks: [] },
        [prefix]: { headers: html, chunks: [home('')] },
      });
      assert.equal(count(urls, `${prefix}about`), 0, prefix);
    }
  });

  it('tries only the root paths on a homepage that has no language and no locale', async () => {
    const { urls } = await scan('https://plain.example', {
      '/': {
        headers: html,
        chunks: [`<html><body><main>${copy('Boots, made by hand. ')}</main></body></html>`],
      },
    });
    const aboutPaths = urls
      .map((url) => new URL(url).pathname)
      .filter((path) => path.includes('about'));
    assert.deepEqual(aboutPaths, ['/about', '/about-us']);
  });

  it('finds the trust pages at the second root path when the homepage links to none', async () => {
    const { trust } = await scan('https://plain.example', {
      '/': { headers: html, chunks: [home('')] },
      '/about-us': trustPage('About us'),
      '/contact-us': trustPage('Contact us'),
      '/privacy-policy': trustPage('Privacy policy'),
    });
    assert.equal(trust.status, 'pass', trust.evidence);
  });

  it('takes a page with exactly the minimum text when the first URL fails', async () => {
    const { trust } = await scan('https://plain.example', {
      '/': { headers: html, chunks: [home('')] },
      '/about-us': {
        headers: html,
        chunks: [`<html lang="en"><body><main><p>${'a'.repeat(200)}</p></main></body></html>`],
      },
    });
    assert.match(trust.evidence, /own for: about \(\S+\)\. It found/);
  });

  it('tries the root path when the linked page is a stub or an error page', async () => {
    const { trust } = await scan('https://plain.example', {
      '/': {
        headers: html,
        chunks: [home('<a href="/about-stub">About</a> <a href="/gone">Contact</a>')],
      },
      '/about-stub': { headers: html, chunks: ['<html lang="en"><body>hi</body></html>'] },
      '/about': trustPage('About'),
      '/gone': {
        status: 404,
        headers: html,
        chunks: [page('Contact', copy('This page moved. Search the site or go back home. '))],
      },
      '/contact': trustPage('Contact'),
    });
    assert.match(trust.evidence, /own for: about \(\S+\), contact \(\S+\)\. It found/);
  });

  it('tries the root path when the linked page is the homepage again', async () => {
    const homepage = home('<a href="/info">About</a>');
    const { trust } = await scan('https://plain.example', {
      '/': { headers: html, chunks: [homepage] },
      '/info': { headers: html, chunks: [homepage] },
      '/about': trustPage('About'),
    });
    assert.match(trust.evidence, /own for: about \(\S+\)\. It found/);
  });

  it('does not take a copy of the homepage for a trust page on a scan of another page', async () => {
    const homepage = home('');
    const { fetch } = routedFetch({
      '/': { headers: html, chunks: [homepage] },
      '/about-us': { headers: html, chunks: [homepage] },
      '/pricing': trustPage('Pricing'),
    });
    const options = { fetch, resolveDns: stubResolver({}), uaProbes: false };
    const origin = await scanOrigin('https://plain.example', options);
    const report = await scanPage('https://plain.example/pricing', origin, options);
    const trust = requireCheck(report, 'trust-pages');
    assert.equal(trust.status, 'fail', trust.evidence);
  });

  it('does not credit a copy of the homepage at the first trust URL on a scan of another page', async () => {
    const homepage = home('');
    const { fetch } = routedFetch({
      '/': { headers: html, chunks: [homepage] },
      '/about': { headers: html, chunks: [homepage] },
      '/pricing': trustPage('Pricing'),
    });
    const options = { fetch, resolveDns: stubResolver({}), uaProbes: false };
    const origin = await scanOrigin('https://plain.example', options);
    const report = await scanPage('https://plain.example/pricing', origin, options);
    const trust = requireCheck(report, 'trust-pages');
    assert.equal(trust.status, 'fail', trust.evidence);
  });

  it('requests a linked trust page once when the interior sample also picks it', async () => {
    const { urls } = await scan('https://plain.example', {
      '/': {
        headers: html,
        chunks: [
          home(
            '<a href="/company/about">About</a> <a href="/company/contact">Contact</a> ' +
              '<a href="/legal/privacy">Privacy</a>',
          ),
        ],
      },
      '/company/about': trustPage('About'),
      '/company/contact': trustPage('Contact'),
      '/legal/privacy': trustPage('Privacy'),
    });
    for (const path of ['/company/about', '/company/contact', '/legal/privacy']) {
      assert.equal(count(urls, path), 1, path);
    }
  });

  it('tries only the primary path under the locale prefix', async () => {
    const { urls } = await scan('https://docs.example', {
      '/': { status: 302, headers: { location: '/en-US/' }, chunks: [] },
      '/en-US/': { headers: html, chunks: [home('')] },
    });
    assert.equal(count(urls, '/en-US/about'), 1);
    assert.equal(count(urls, '/en-US/about-us'), 0);
  });
});

describe('readiness: trust pages and the probe of a missing path', () => {
  it('marks the check unmeasured when the probe of a missing path got no answer', async () => {
    const { fetch: site } = routedFetch(GOOD_ROUTES);
    const refusedProbe: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (!new URL(url).pathname.startsWith('/honeyguide-probe-')) return site(input, init);
      return new Response(null, { status: 429, headers: { 'retry-after': '0' } });
    };

    const report = await scanWithFetch('https://store.example', refusedProbe, { uaProbes: false });

    const check = requireCheck(report, 'trust-pages');
    assert.equal(check.unmeasured, true, check.evidence);
  });
});
