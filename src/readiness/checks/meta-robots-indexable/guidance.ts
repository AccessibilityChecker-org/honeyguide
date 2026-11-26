import type { GuidanceEntry } from '../../report.js';

export const metaRobotsIndexableGuidance: GuidanceEntry = {
  problem: 'A noindex rule keeps your homepage out of each index',
  standards: ['robots meta', 'RFC 9309'],
  meaning:
    'A noindex rule on your homepage tells each crawler not to index the page. This includes the crawlers that build the indexes from which AI assistants answer. The rule often stays after a move from a test environment, and it can stay for months before a person sees it.',
  steps: [
    'Remove each robots meta tag with noindex or nofollow from the pages that you want in an index.',
    'Examine the X-Robots-Tag response header too. It has the same effect, and it is not in the HTML.',
    'Use noindex only for pages that must stay private.',
  ],
  good: {
    label: 'A page that a crawler can index',
    lang: 'html',
    code: '<meta name="robots" content="index, follow">',
  },
  bad: {
    label: 'A page that no assistant can find',
    lang: 'html',
    code: '<meta name="robots" content="noindex, nofollow">',
  },
};
