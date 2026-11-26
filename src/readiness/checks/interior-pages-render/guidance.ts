import type { GuidanceEntry } from '../../report.js';

export const interiorPagesRenderGuidance: GuidanceEntry = {
  problem: 'The other pages have no content without JavaScript, but the homepage has',
  standards: [],
  meaning:
    'Frequently, the server renders the homepage and not the pages that the homepage links to. The agent can read the homepage. It then gets an empty page where your products or articles are.',
  steps: [
    'Render each page template on the server, as you do for the homepage.',
    'Examine the search pages and the list pages first. A script usually builds them in the browser.',
    'Test a category page and a detail page with JavaScript off.',
  ],
};
