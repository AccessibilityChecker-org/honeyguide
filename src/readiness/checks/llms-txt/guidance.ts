import type { GuidanceEntry } from '../../report.js';

export const llmsTxtGuidance: GuidanceEntry = {
  problem: 'The site has no llms.txt, so no file tells a model what you offer and where',
  standards: ['llms.txt'],
  meaning:
    'llms.txt is a short Markdown file for language models. It states what your site offers and where the important pages are. It is the one file that you write directly for a model, so it is the simplest way to control how an assistant describes you.',
  steps: [
    'Create /llms.txt with an H1 that names your organisation, and a summary of one line.',
    'List the important pages below headings. Write each page as a Markdown link with a short description.',
    'Keep the file below some hundreds of lines, and update it when the site changes.',
  ],
  good: {
    label: '/llms.txt',
    lang: 'markdown',
    code: `# Example Health

> Hospital group in Pennsylvania. Find a doctor, book care, pay a bill.

## Care
- [Find a doctor](https://example.com/find-a-doctor): search by specialty and location
- [Locations](https://example.com/locations): hospitals and clinics with hours

## Admin
- [Pay a bill](https://example.com/billing): online payment and billing questions`,
  },
  docs: { label: 'llms.txt proposal', url: 'https://llmstxt.org/' },
};
