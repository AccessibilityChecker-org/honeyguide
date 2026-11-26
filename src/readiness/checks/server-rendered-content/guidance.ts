import type { GuidanceEntry } from '../../report.js';

export const serverRenderedContentGuidance: GuidanceEntry = {
  problem: 'The page has no content until JavaScript runs, and many agents do not run it',
  partialProblem: 'The page has very little text for an agent to use',
  standards: [],
  meaning:
    'Many agents read the HTML that your server sends and do not run your JavaScript. If the page has no content before the script runs, those agents get an empty page. They then conclude that the page has no information. A page that the server sends complete, but with almost no text, gives them the same result.',
  steps: [
    'Put the important content in the HTML that the server sends: headings, prices, product names and body text.',
    'If the content now comes from a script, render it on the server or at build time. Let the script add to that HTML, and not replace it.',
    'Test with JavaScript off, or with curl, and read the HTML that comes back.',
  ],
  good: {
    label: 'Content in the HTML that the server sends',
    lang: 'html',
    code: `<main>
  <h1>Blue Widget</h1>
  <p class="price">£24.00</p>
</main>`,
  },
  bad: {
    label: 'No content until the script runs',
    lang: 'html',
    code: `<div id="root"></div>
<script src="/app.js"></script>`,
  },
};
