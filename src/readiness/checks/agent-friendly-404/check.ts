import type { CheckDefinition, CheckResult, ScanContext } from '../../scan-types.js';
import { describeResponse } from '../../analysis/responses.js';

function agentFriendly404(context: ScanContext): CheckResult {
  const { notFound } = context;
  const status = notFound.status;
  const probe = `${notFound.requestedUrl}, a path that does not exist,`;
  if (status === 404 || status === 410) {
    const helpful = /sitemap|llms\.txt/i.test(notFound.body) || notFound.body.includes('href=');
    const extra = helpful ? ' with a page that has links' : '';
    return { status: 'pass', evidence: `${probe} answered HTTP ${status}${extra}` };
  }
  if (status === 200) {
    return {
      status: 'fail',
      evidence: `${probe} answered HTTP 200, so a client cannot know that the page is missing`,
    };
  }
  if (status === 0) {
    const reason = notFound.failure?.message ?? 'network error';
    return { status: 'partial', evidence: `${describeResponse(notFound)}: ${reason}` };
  }
  return { status: 'partial', evidence: `${probe} answered HTTP ${status}` };
}

export const agentFriendly404Check: CheckDefinition<'agent-friendly-404'> = {
  id: 'agent-friendly-404',
  name: 'Missing pages fail honestly',
  category: 'discovery',
  bucket: 'core',
  weight: 4,
  audiences: ['browser_agent_usability'],
  remediation:
    'Answer a request for a missing page with status 404. Do not answer with status 200 and the page of the app. With status 200, a machine cannot know that the URL has no page. Put links to other pages on the 404 page.',
  run: agentFriendly404,
};
