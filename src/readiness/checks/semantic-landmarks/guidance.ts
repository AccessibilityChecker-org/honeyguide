import type { GuidanceEntry } from '../../report.js';

export const semanticLandmarksGuidance: GuidanceEntry = {
  problem: 'The page has no landmarks, so an agent cannot tell the content from the navigation',
  standards: ['HTML', 'ARIA', 'WCAG 1.3.1'],
  meaning:
    'Landmarks tell an agent which part of the page is the content, and which parts are the navigation, the header and the footer. Without landmarks, the agent must guess. It then frequently reads the menu as the content of the page.',
  steps: [
    'Put the content of the page in one main element.',
    'Use header, nav and footer for the parts of the page that are not its content.',
    'Give each landmark that occurs more than once its own accessible name.',
  ],
  good: {
    label: 'A page that marks its content',
    lang: 'html',
    code: `<header>…</header>
<nav aria-label="Primary">…</nav>
<main>
  <h1>Find a doctor</h1>
</main>
<footer>…</footer>`,
  },
  bad: {
    label: 'A page with div elements only',
    lang: 'html',
    code: `<div class="header">…</div>
<div class="content">…</div>`,
  },
  wcag: {
    criterion: '1.3.1',
    name: 'Info and Relationships',
    level: 'A',
    axeRules: ['region', 'landmark-one-main', 'landmark-unique'],
    why: 'Landmarks name the regions of a page. Without them, a screen reader user and an agent must guess where each part is.',
  },
};
