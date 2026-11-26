import type { CheckDefinition, CheckResult, ScanContext } from '../../scan-types.js';

function headingHierarchy(context: ScanContext): CheckResult {
  const headings = context.headings;
  const url = context.page.url;
  if (headings.length === 0) {
    return { status: 'fail', evidence: `${url} has no heading in its HTML` };
  }

  const h1Count = headings.filter((heading) => heading.level === 1).length;
  let skips = 0;
  for (let index = 1; index < headings.length; index += 1) {
    const previous = headings[index - 1];
    const current = headings[index];
    if (previous === undefined || current === undefined) continue;
    if (current.level > previous.level + 1) skips += 1;
  }

  if (h1Count === 1 && skips === 0) {
    return {
      status: 'pass',
      evidence: `${url} has ${headings.length} headings, one H1 and no skipped level`,
    };
  }
  const problems = [
    h1Count === 0 ? 'no H1' : null,
    h1Count > 1 ? `${h1Count} H1 elements` : null,
    skips > 0 ? `${skips} skipped levels` : null,
  ].filter((problem): problem is string => problem !== null);
  return {
    status: 'partial',
    evidence: `${url} has ${headings.length} headings, with ${problems.join(' and ')}`,
  };
}

export const headingHierarchyCheck: CheckDefinition<'heading-hierarchy'> = {
  id: 'heading-hierarchy',
  name: 'Heading hierarchy',
  category: 'content',
  bucket: 'core',
  weight: 4,
  audiences: ['browser_agent_usability'],
  remediation:
    'Use one H1, and do not skip a level (for example from H2 to H4). An agent builds the outline of your page from the headings.',
  run: headingHierarchy,
};
