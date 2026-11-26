import type { GuidanceEntry } from '../../report.js';

export const jsonErrorResponsesGuidance: GuidanceEntry = {
  problem: 'The API answers an error with HTML, so an agent cannot read the cause and tries again',
  standards: ['RFC 9457'],
  meaning:
    'When an API answers an error with an HTML page, the agent gets markup and no cause. It usually sends the same call again and gets the same page. The agent then uses its requests on calls that cannot succeed.',
  steps: [
    'Answer an error on an API route with JSON that has a code and a message for a person.',
    'Use the correct status code. Do not answer with status 200 and an error in the body.',
    'Use the problem details format of RFC 9457. Many clients can read it already.',
  ],
  good: {
    label: 'An error that an agent can use',
    lang: 'http',
    code: `HTTP/1.1 422 Unprocessable Content
Content-Type: application/problem+json

{
  "type": "https://example.com/errors/invalid-date",
  "title": "Invalid appointment date",
  "detail": "The date must be in the future.",
  "status": 422
}`,
  },
  docs: { label: 'RFC 9457, problem details', url: 'https://www.rfc-editor.org/rfc/rfc9457' },
};
