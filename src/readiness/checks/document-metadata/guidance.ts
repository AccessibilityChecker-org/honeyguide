import type { GuidanceEntry } from '../../report.js';

export const documentMetadataGuidance: GuidanceEntry = {
  problem: 'The page does not have a complete title, description and canonical URL',
  standards: ['HTML', 'WCAG 2.4.2'],
  meaning:
    'An agent uses the title, the description and the canonical URL to decide what a page is, and which copy of it is the original. When these are missing, or equal on many pages, an agent cannot tell your pages apart. It can then select the page of another site.',
  steps: [
    'Give each page its own title element that names the subject of the page.',
    'Write a meta description that describes that page, and not the company.',
    'Set a canonical link, so that copies point to the page that you want an agent to cite.',
  ],
  good: {
    label: 'Sufficient data to identify the page',
    lang: 'html',
    code: `<title>Blue Widget, Example Store</title>
<meta name="description" content="A blue widget, 40mm, in stock.">
<link rel="canonical" href="https://example.com/products/widget">`,
  },
  wcag: {
    criterion: '2.4.2',
    name: 'Page Titled',
    level: 'A',
    axeRules: ['document-title'],
    why: 'The title is the first item that tells a screen reader user and an agent which page this is.',
  },
};
