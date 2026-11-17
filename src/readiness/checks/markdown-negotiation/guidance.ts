import type { GuidanceEntry } from '../../report.js';

export const markdownNegotiationGuidance: GuidanceEntry = {
  problem: 'An agent that asks for Markdown gets HTML with layout and scripts',
  standards: ['RFC 9110', 'CommonMark'],
  meaning:
    'An agent reads Markdown more reliably than HTML with layout and scripts. If you answer a request with Accept: text/markdown with a Markdown version of the page, the model gets your content with almost no other text.',
  steps: [
    'Send a Markdown version of the page when the request asks for text/markdown.',
    'Send Vary: Accept, so that a cache keeps the two versions apart.',
    'Send the same HTML as before to each other client.',
  ],
  good: {
    label: 'A correct answer to a request for Markdown',
    lang: 'http',
    code: `GET /products/widget
Accept: text/markdown

HTTP/1.1 200 OK
Content-Type: text/markdown; charset=utf-8
Vary: Accept`,
  },
  docs: {
    label: 'RFC 9110, content negotiation',
    url: 'https://www.rfc-editor.org/rfc/rfc9110#name-content-negotiation',
  },
};
