import type { GuidanceEntry } from '../../report.js';

export const agentFriendly404Guidance: GuidanceEntry = {
  problem: 'A missing page answers with status 200, so an agent reads the error page as content',
  standards: ['RFC 9110'],
  meaning:
    'When a missing page answers with status 200 and the text "not found", the agent gets no error. It reads the error page as your content, and it can report the text of that page as a fact about your site.',
  steps: [
    'Answer with status 404 for a page that does not exist. Do not answer with status 200 and an error page.',
    'Answer with status 410 for a page that you removed on purpose.',
    'Put a search field and some links on the error page, so that a visitor can continue.',
  ],
  good: {
    label: 'A correct response for a missing page',
    lang: 'http',
    code: `HTTP/1.1 404 Not Found
Content-Type: text/html; charset=utf-8`,
  },
  bad: {
    label: 'A missing page that answers with status 200',
    lang: 'http',
    code: `HTTP/1.1 200 OK

<h1>Sorry, we couldn't find that page</h1>`,
  },
};
