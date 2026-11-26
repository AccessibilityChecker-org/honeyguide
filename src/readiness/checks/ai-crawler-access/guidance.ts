import type { GuidanceEntry } from '../../report.js';

export const aiCrawlerAccessGuidance: GuidanceEntry = {
  problem: 'robots.txt disallows AI crawlers',
  partialProblem: 'The site has no robots.txt, so it declares no crawler policy',
  standards: ['robots.txt', 'RFC 9309'],
  meaning:
    'An agent reads robots.txt before it reads a page. A rule that disallows all crawlers, or a rule that names the AI crawlers, removes your site from the answers of assistants. This includes answers about your own products.',
  steps: [
    'Decide which crawlers you want to allow. A block is a valid decision when you make it on purpose.',
    'Remove each Disallow rule for an agent that you did not intend to block.',
    'Keep the Sitemap line. A crawler finds the other pages of the site through it.',
  ],
  good: {
    label: 'A robots.txt that allows assistants',
    lang: 'text',
    code: `User-agent: *
Allow: /

Sitemap: https://example.com/sitemap.xml`,
  },
  bad: {
    label: 'A block that the owner did not intend',
    lang: 'text',
    code: `User-agent: ChatGPT-User
Disallow: /

User-agent: Claude-User
Disallow: /`,
  },
  docs: { label: 'robots.txt specification', url: 'https://www.rfc-editor.org/rfc/rfc9309.html' },
};
