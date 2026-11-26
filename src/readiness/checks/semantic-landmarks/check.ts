import type { CheckDefinition, CheckResult, ScanContext } from '../../scan-types.js';

const LANDMARK_TAGS = ['main', 'nav', 'header', 'footer'] as const;

const LANDMARK_ROLES: Readonly<Record<string, string>> = {
  main: 'main',
  navigation: 'nav',
  banner: 'header',
  contentinfo: 'footer',
};

function semanticLandmarks(context: ScanContext): CheckResult {
  const { document } = context;
  const tags = LANDMARK_TAGS.filter((tag) => document.has(tag));

  const roles = new Set<string>();
  for (const element of document.allElements()) {
    const role = (element.attr('role') ?? '').toLowerCase();
    const mapped = LANDMARK_ROLES[role];
    if (mapped !== undefined) roles.add(mapped);
  }

  const distinct = new Set<string>([...tags, ...roles]);
  const url = context.page.url;
  if (distinct.size >= 3) {
    return { status: 'pass', evidence: `${url} has the landmarks ${[...distinct].join(', ')}` };
  }
  if (distinct.size >= 1) {
    return {
      status: 'partial',
      evidence: `${url} has only ${distinct.size} of the 4 landmarks: ${[...distinct].join(', ')}`,
    };
  }
  return { status: 'fail', evidence: `${url} has no landmark element in its HTML` };
}

export const semanticLandmarksCheck: CheckDefinition<'semantic-landmarks'> = {
  id: 'semantic-landmarks',
  name: 'Semantic landmarks',
  category: 'content',
  bucket: 'core',
  weight: 4,
  audiences: ['browser_agent_usability'],
  remediation:
    'Put the regions of the page in <main>, <nav>, <header> and <footer>, or give them ARIA landmark roles. An agent uses the landmarks to find the regions of the page before it acts.',
  run: semanticLandmarks,
};
