import type { GuidanceEntry } from '../../report.js';

export const llmsQualityGuidance: GuidanceEntry = {
  problem: 'llms.txt is not a short list of links to the important pages',
  standards: ['llms.txt'],
  meaning:
    'llms.txt is useful because it is short. A model can read the full file and then knows which page to read next. A file that copies the content of the site does not help the model to find a page.',
  steps: [
    'Write the file as a list of contents, and not as a description of the company.',
    'Link to the full pages. Do not copy their content into the file.',
    'Remove each line that is marketing text and not a link to a page.',
  ],
};
