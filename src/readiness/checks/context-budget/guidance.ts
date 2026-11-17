import type { GuidanceEntry } from '../../report.js';

export const contextBudgetGuidance: GuidanceEntry = {
  problem: 'A page has more text than a model can read in one pass',
  standards: [],
  meaning:
    'A model reads a page in a context window of a fixed size. A page with inline scripts, the full navigation and tracking markup can fill that window before the content starts. The agent then reads your header and none of the content.',
  steps: [
    'Keep the HTML small. Move scripts and styles to external files.',
    'Do not put the full navigation as inline markup on each page.',
    'Put the content near the start of the document, before the navigation and the footer.',
  ],
};
