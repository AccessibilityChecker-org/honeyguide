import type { GuidanceEntry } from '../../types.js';

export const agentsMdGuidance: GuidanceEntry = {
  problem: 'The site has no AGENTS.md, so each agent uses its own default rules',
  standards: ['AGENTS.md'],
  meaning:
    'In AGENTS.md, you tell an agent what it can do on your site, what it must not do, how many requests it can send, and how to contact you. Without the file, each agent follows its own default rules on your servers.',
  steps: [
    'Publish /AGENTS.md with the actions that you permit and the actions that you do not want.',
    'State the request rate that you accept, and a contact address.',
    'Name your API or MCP server if you have one, so that agents use it and do not read the HTML pages.',
  ],
  good: {
    label: '/AGENTS.md',
    lang: 'markdown',
    code: `# Agent instructions

You may browse public pages and read pricing.
Please do not submit contact or booking forms on a person's behalf without confirmation.

## Rate
Up to 1 request per second.

## Better routes
- API: https://example.com/openapi.json
- Contact: agents@example.com`,
  },
};
