import type { CheckDefinition, CheckResult, ScanContext } from '../../types.js';
import { describeResponse, looksLikeText } from '../../analysis/responses.js';
import { byteLength } from '../shared.js';

function agentsMd(context: ScanContext): CheckResult {
  const { agentsMd: response } = context.resources;
  if (response.ok && looksLikeText(response)) {
    return {
      status: 'pass',
      evidence: `${response.requestedUrl} answered with ${byteLength(response.body)} bytes of text`,
    };
  }
  if (response.ok) {
    return {
      status: 'fail',
      evidence: `${response.requestedUrl} answered with an HTML page, not with a text file`,
    };
  }
  return { status: 'fail', evidence: describeResponse(response) };
}

export const agentsMdCheck: CheckDefinition<'agents-md'> = {
  id: 'agents-md',
  name: 'AGENTS.md guide',
  category: 'machine-content',
  bucket: 'extended',
  weight: 2,
  audiences: [],
  remediation:
    'Publish /AGENTS.md with instructions for agents on your site: what they can do, when to use your site, the request rate that you accept, and the important entry points.',
  run: agentsMd,
};
