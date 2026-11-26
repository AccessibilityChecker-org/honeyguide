import type { GuidanceEntry } from '../../report.js';

export const headingHierarchyGuidance: GuidanceEntry = {
  problem: 'The headings do not make an outline, so an agent cannot find the parts of the page',
  standards: ['HTML', 'WCAG 1.3.1'],
  meaning:
    'An agent uses the headings as the outline of a page. From the outline, it finds which part answers the question that it has. A page with no H1, or with an H4 directly after an H1, gives the agent no outline.',
  steps: [
    'Use one H1 on each page, and let it name the subject of the page.',
    'Do not skip a level: put an H2 below an H1, and an H3 below an H2.',
    'Use headings for the structure, and CSS for the size of the text.',
  ],
  good: {
    label: 'A correct outline',
    lang: 'html',
    code: `<h1>Find a doctor</h1>
  <h2>Primary care</h2>
    <h3>Accepting new patients</h3>`,
  },
  bad: {
    label: 'A title that is not a heading, and a skipped level',
    lang: 'html',
    code: `<div class="page-title">Find a doctor</div>
<h4>Primary care</h4>`,
  },
  wcag: {
    criterion: '1.3.1',
    name: 'Info and Relationships',
    level: 'A',
    axeRules: ['heading-order', 'page-has-heading-one', 'empty-heading'],
    why: 'A screen reader and an agent use the headings to find the parts of a page.',
  },
};
