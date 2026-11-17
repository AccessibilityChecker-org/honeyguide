import type { GuidanceEntry } from '../../report.js';

export const imgAltCoverageGuidance: GuidanceEntry = {
  problem: 'Images have no alternative text, so an agent does not get their information',
  standards: ['HTML', 'WCAG 1.1.1'],
  meaning:
    'An image with no alternative text gives no information to a reader that cannot see it. When the image is a product photo, a chart or a button, the agent does not get the information that the image shows.',
  steps: [
    'Describe the information that the image gives, and not only the objects in it.',
    'Use alt="" for an image that is only decoration, so that a reader skips it on purpose.',
    'Do not omit the alt attribute. Without it, a reader must guess what the image is.',
  ],
  good: {
    label: 'An image with information, and an image for decoration',
    lang: 'html',
    code: `<img src="/widget.jpg" alt="Blue widget, 40mm, shown from the front">
<img src="/divider.svg" alt="">`,
  },
  bad: {
    label: 'An image with a file name and no description',
    lang: 'html',
    code: '<img src="/IMG_2841.jpg">',
  },
  wcag: {
    criterion: '1.1.1',
    name: 'Non-text Content',
    level: 'A',
    axeRules: ['image-alt', 'input-image-alt', 'area-alt'],
    why: 'An image with no alternative text gives no information to a reader that cannot see it.',
  },
};
