import type { GuidanceEntry } from '../../report.js';

export const mcpDiscoveryGuidance: GuidanceEntry = {
  problem: 'The MCP server has no discovery document, so an agent cannot find your tools',
  standards: ['MCP'],
  meaning:
    'An agent does not use an MCP server that it cannot find. With a discovery document, an assistant can connect to your tools when the customer names your organisation. Without it, a person must write the URL of the server into a configuration file.',
  steps: [
    'Publish /.well-known/mcp.json with the URL of your server.',
    'Name the server in llms.txt and AGENTS.md too.',
    'Give each tool a name and a description that a new user can understand.',
  ],
  good: {
    label: '/.well-known/mcp.json',
    lang: 'json',
    code: `{
  "servers": [{
    "name": "example-health",
    "url": "https://mcp.example.com",
    "description": "Search doctors, check locations, request appointments."
  }]
}`,
  },
  docs: { label: 'Model Context Protocol', url: 'https://modelcontextprotocol.io/' },
};
