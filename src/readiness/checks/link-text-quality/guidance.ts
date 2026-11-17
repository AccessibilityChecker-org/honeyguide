import type { GuidanceEntry } from '../../report.js';

export const linkTextQualityGuidance: GuidanceEntry = {
  problem: 'The link texts do not name their targets, so an agent cannot select a link',
  standards: ['WCAG 2.4.4'],
  meaning:
    'An agent decides which link to follow from the text of the link only. It does not see the page around the link. "Click here" and "Read more" do not name a target, so the agent guesses, or it does not follow the link.',
  steps: [
    'Write a link text that names the target without the text around it.',
    'Do not use a URL or the word "here" as the full text of a link.',
    'If the design needs a short text, add an aria-label with the full meaning.',
  ],
  good: {
    label: 'A link text that names its target',
    lang: 'html',
    code: '<a href="/doctors/primary-care">Browse primary care doctors</a>',
  },
  bad: {
    label: 'A link text with no meaning of its own',
    lang: 'html',
    code: '<a href="/doctors/primary-care">Click here</a>',
  },
  wcag: {
    criterion: '2.4.4',
    name: 'Link Purpose (In Context)',
    level: 'A',
    axeRules: ['link-name', 'link-in-text-block'],
    why: '"Click here" does not tell a screen reader user or an agent where the link goes.',
  },
};
