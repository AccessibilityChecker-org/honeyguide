import type { CheckDefinition, CheckResult, ScanContext } from '../../scan-types.js';

const GENERIC_LINK_TEXT: ReadonlySet<string> = new Set([
  'click here',
  'here',
  'link',
  'this',
  'read more',
  'more',
  'learn more',
  'details',
  'view',
  'open',
  'continue',
  'go',
  'see more',
]);

const LINK_SAMPLE_LIMIT = 200;

function linkTextQuality(context: ScanContext): CheckResult {
  const texts = context.document
    .links()
    .map((link) => link.text.toLowerCase())
    .filter((text) => text !== '')
    .slice(0, LINK_SAMPLE_LIMIT);
  if (texts.length === 0) {
    return {
      status: 'partial',
      evidence: `${context.page.url} has no link with text in its HTML`,
    };
  }

  const generic = texts.filter((text) => GENERIC_LINK_TEXT.has(text)).length;
  const percent = Math.round((generic / texts.length) * 100);
  const evidence = `${context.page.url}: ${generic} of ${texts.length} sampled links (${percent}%) have generic text such as "read more" or "here"`;
  if (percent <= 5) return { status: 'pass', evidence };
  return { status: percent <= 20 ? 'partial' : 'fail', evidence };
}

export const linkTextQualityCheck: CheckDefinition<'link-text-quality'> = {
  id: 'link-text-quality',
  name: 'Descriptive link text',
  category: 'content',
  bucket: 'core',
  weight: 4,
  audiences: ['browser_agent_usability'],
  remediation:
    'Replace link texts such as "click here" and "learn more" with a text that names the target. An agent that reads the list of links must know where each link goes.',
  run: linkTextQuality,
};
