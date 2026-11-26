import type { GuidanceEntry } from '../../report.js';

export const agentsJsonGuidance: GuidanceEntry = {
  problem: 'The site has no agents.json, so no file connects the goals of a customer to your API',
  standards: ['agents.json'],
  meaning:
    'agents.json connects each goal of a customer to the API calls that reach it. For example, it tells an agent which three endpoints to call, and in which sequence, for the request "book me an appointment".',
  steps: [
    'Publish /.well-known/agents.json.',
    'Describe each goal as a flow with a name over the API that you have.',
    'Keep it equal to the OpenAPI document that it refers to.',
  ],
};
