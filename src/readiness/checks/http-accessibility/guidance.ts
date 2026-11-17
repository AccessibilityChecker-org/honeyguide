import type { GuidanceEntry } from '../../report.js';

export const httpAccessibilityGuidance: GuidanceEntry = {
  problem: 'Your homepage does not answer a plain HTTP request with a page',
  standards: ['RFC 9110'],
  meaning:
    'Each agent first requests your homepage with a plain HTTP request. If that request fails, gets no answer in time, or gets an error status, most agents do not try again. The agent then reports that it cannot reach your site.',
  steps: [
    'Make sure that the domain without a path answers a GET request with status 200. One redirect to your main host is also correct.',
    'Test the response from a network that is not yours, and without the cache of your CDN.',
    'Keep the time to the first byte below 2 seconds. Some agents stop a request to a slower site.',
  ],
  good: {
    label: 'A correct first response',
    lang: 'http',
    code: `GET / HTTP/1.1
Host: example.com

HTTP/1.1 200 OK
Content-Type: text/html; charset=utf-8`,
  },
};
