import type { GuidanceEntry } from '../../report.js';

export const redirectHygieneGuidance: GuidanceEntry = {
  problem: 'A page that only redirects uses the steps that an agent has for a task',
  standards: ['RFC 9110'],
  meaning:
    'An agent has a limited number of steps for a task. Each redirect is one request, and so is each page that only sends the visitor to another page. The agent then has fewer requests left to read your content.',
  steps: [
    'Redirect directly to the final URL, with no URL between them.',
    'Use status 301 for a permanent move, so that a client keeps the new address.',
    'Remove each page that has only a meta refresh or a JavaScript redirect.',
  ],
  good: {
    label: 'One permanent redirect',
    lang: 'http',
    code: `HTTP/1.1 301 Moved Permanently
Location: https://example.com/products/widget`,
  },
  bad: {
    label: 'A redirect in the page, which an agent can fail to follow',
    lang: 'html',
    code: '<meta http-equiv="refresh" content="0; url=/products/widget">',
  },
};
