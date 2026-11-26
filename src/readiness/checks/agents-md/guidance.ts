import type { GuidanceEntry } from '../../report.js';

export const agentsMdGuidance: GuidanceEntry = {
  problem: 'The site has no AGENTS.md, so each agent uses its own default rules',
  standards: ['AGENTS.md'],
  meaning:
    'In AGENTS.md, you tell an agent what it can do on your site and what it must not do. You also state how many requests it can send, and how to contact you. Without the file, each agent follows its own default rules on your servers.',
  steps: [
    'Publish /AGENTS.md with the actions that you permit and the actions that you do not want.',
    'State the request rate that you accept, and a contact address.',
    'If you have an API or an MCP server, name it. Agents then use it and do not read the HTML pages.',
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
