import type { CheckDefinition, CheckResult, ScanContext } from '../../scan-types.js';

function imageAltCoverage(context: ScanContext): CheckResult {
  const images = context.document.elements('img');
  if (images.length === 0) {
    return { status: 'pass', evidence: `${context.page.url} has no <img> element in its HTML` };
  }
  const withAlt = images.filter((image) => image.hasAttr('alt')).length;
  const percent = Math.round((withAlt / images.length) * 100);
  const evidence = `${context.page.url}: ${withAlt} of ${images.length} images (${percent}%) have an alt attribute`;
  if (percent >= 90) return { status: 'pass', evidence };
  return { status: percent >= 50 ? 'partial' : 'fail', evidence };
}

export const imgAltCoverageCheck: CheckDefinition<'img-alt-coverage'> = {
  id: 'img-alt-coverage',
  name: 'Image alt coverage',
  category: 'content',
  bucket: 'core',
  weight: 4,
  audiences: ['browser_agent_usability'],
  remediation:
    'Give each image with information an alt attribute, and each image for decoration an empty alt="". An agent gets no information from an image without alternative text.',
  run: imageAltCoverage,
};
