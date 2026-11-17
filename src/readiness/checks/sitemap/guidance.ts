import type { GuidanceEntry } from '../../report.js';

export const sitemapGuidance: GuidanceEntry = {
  problem: 'The site has no XML sitemap, so an agent finds only the pages that have links',
  standards: ['sitemaps.org', 'robots.txt'],
  meaning:
    'A sitemap tells an agent which pages the site has. Without a sitemap, the agent finds only the pages that it can reach through links. On a site that builds its links with JavaScript, that can be the homepage only.',
  steps: [
    'Publish an XML sitemap, and declare it in robots.txt.',
    'Include a lastmod date for each URL. An agent uses the date to decide if it must read the page again.',
    'Use a sitemap index when the sitemap has more than 50,000 URLs.',
  ],
  good: {
    label: 'A sitemap entry with the date of the last change',
    lang: 'xml',
    code: `<url>
  <loc>https://example.com/products/widget</loc>
  <lastmod>2026-08-14</lastmod>
</url>`,
  },
  docs: { label: 'sitemaps.org protocol', url: 'https://www.sitemaps.org/protocol.html' },
};
