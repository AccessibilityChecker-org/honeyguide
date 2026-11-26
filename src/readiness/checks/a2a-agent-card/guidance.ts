import type { GuidanceEntry } from '../../report.js';

export const a2aAgentCardGuidance: GuidanceEntry = {
  problem: 'The site has no A2A agent card, so no agent can give a task to your agent',
  standards: ['A2A'],
  meaning:
    'From an agent card, an agent learns what your agent can do and how to send it a request. The card has the same function for an agent as a page with your services has for a person. Without a card, no agent can give a task to your agent.',
  steps: [
    'Publish an Agent Card at /.well-known/agent-card.json.',
    'Describe the skills that you offer, with the form of the input and the output.',
    'Give the endpoint and the authentication that it needs.',
  ],
  good: {
    label: '/.well-known/agent-card.json',
    lang: 'json',
    code: `{
  "name": "Example Health Assistant",
  "description": "Finds doctors and requests appointments.",
  "url": "https://agent.example.com/a2a",
  "skills": [{
    "id": "find-doctor",
    "description": "Find a doctor by specialty and location"
  }]
}`,
  },
};
