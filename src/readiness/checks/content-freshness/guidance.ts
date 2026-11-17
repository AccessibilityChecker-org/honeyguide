import type { GuidanceEntry } from '../../report.js';

export const contentFreshnessGuidance: GuidanceEntry = {
  problem:
    'The page does not say when its content changed, so an agent cannot tell if it is current',
  standards: ['RFC 9110', 'Open Graph'],
  meaning:
    'An agent must decide if its copy of a page is current. Without a date of the last change, the agent has two options. It requests each page again, which uses your bandwidth. Or it trusts an old copy, which gives your customer wrong information.',
  steps: [
    'Send a Last-Modified header, and answer If-Modified-Since correctly.',
    'Add article:modified_time or og:updated_time to the content pages.',
    'Include dateModified in your JSON-LD.',
  ],
  good: {
    label: 'Three ways to give the date of the last change',
    lang: 'html',
    code: `Last-Modified: Tue, 12 Aug 2026 09:14:00 GMT

<meta property="article:modified_time" content="2026-08-12T09:14:00Z">
"dateModified": "2026-08-12"`,
  },
};
