import type { GuidanceEntry } from '../../report.js';

export const httpsTransportGuidance: GuidanceEntry = {
  problem: 'The site uses HTTPS without HSTS, so an attacker can change the first request to HTTP',
  standards: ['RFC 6797', 'RFC 9110'],
  meaning:
    'Agents do not trust a site without HTTPS, and some agents refuse to make a purchase or send a form there. Without HSTS, an attacker can change the first request to HTTP before the redirect to HTTPS occurs.',
  steps: [
    'Use HTTPS for each page, and redirect HTTP permanently.',
    'Send Strict-Transport-Security with a max-age of one year or more.',
    'Add includeSubDomains when each subdomain has a certificate.',
  ],
  good: {
    label: 'The header that prevents a first request with HTTP',
    lang: 'http',
    code: 'Strict-Transport-Security: max-age=31536000; includeSubDomains',
  },
  docs: {
    label: 'RFC 6797, HTTP Strict Transport Security',
    url: 'https://www.rfc-editor.org/rfc/rfc6797',
  },
};
