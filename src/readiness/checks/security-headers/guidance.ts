import type { GuidanceEntry } from '../../report.js';

export const securityHeadersGuidance: GuidanceEntry = {
  problem: 'The basic security headers are missing, so an agent cannot rate the site as safe',
  standards: ['OWASP', 'CSP Level 3'],
  meaning:
    'Some agents spend money or send forms for a customer. More and more of them examine if a site is safe before they do this. When the basic security headers are missing, the agent rates your site lower.',
  steps: [
    'Send X-Content-Type-Options: nosniff.',
    'Set a frame policy with CSP frame-ancestors or with X-Frame-Options.',
    'Add a Referrer-Policy. Add a Content-Security-Policy when you know which resources your pages load.',
  ],
  good: {
    label: 'A basic set of headers',
    lang: 'http',
    code: `X-Content-Type-Options: nosniff
Referrer-Policy: strict-origin-when-cross-origin
Content-Security-Policy: frame-ancestors 'self'`,
  },
  docs: { label: 'OWASP secure headers', url: 'https://owasp.org/www-project-secure-headers/' },
};
