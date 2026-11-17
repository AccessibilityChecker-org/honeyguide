import type { GuidanceEntry } from '../../report.js';

export const agentUaReachabilityGuidance: GuidanceEntry = {
  problem: 'Your site blocks or challenges requests from AI agents',
  standards: ['robots.txt', 'RFC 9309'],
  meaning:
    'Bot protection that blocks each client without the user agent of a browser also blocks the assistants that your customers use. You get the page, and the assistant gets a challenge page. You cannot see this problem from your own browser.',
  steps: [
    'Allow the published assistant agents in your WAF: ChatGPT-User, Claude-User, Perplexity-User, Google-Agent, Meta-ExternalFetcher and the others that you want to serve.',
    'If their traffic is too high, set a rate limit for them. Do not block them.',
    'Test with curl and the user agent of an agent, from an address that is not in your network.',
  ],
  good: {
    label: 'A test that you can run',
    lang: 'bash',
    code: 'curl -sI -A "Mozilla/5.0 (compatible; Claude-User/1.0)" https://example.com | head -1',
  },
};
