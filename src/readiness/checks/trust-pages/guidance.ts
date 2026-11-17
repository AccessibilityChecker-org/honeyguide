import type { GuidanceEntry } from '../../report.js';

export const trustPagesGuidance: GuidanceEntry = {
  problem: 'The about, contact or privacy URL does not give a page with content of its own',
  standards: [],
  meaning:
    'A model requests the about, contact and privacy pages when it decides if you are a real organisation. A page with almost no text, or a page that has content only after JavaScript runs, counts as a missing page.',
  steps: [
    'Make sure that /about, /contact and /privacy each give a page with content of its own.',
    'Put a postal address and a way to contact you in the text. An image or a form alone is not sufficient.',
    'Link to these pages from the footer, so that a crawler can reach them.',
  ],
};
