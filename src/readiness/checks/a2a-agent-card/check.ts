import type { CheckDefinition, CheckResult, ScanContext } from '../../scan-types.js';
import { isUsefulJsonDocument } from '../../analysis/json.js';
import { describeResponse } from '../../analysis/responses.js';
import { REQUIRED_FIELDS } from '../../required-fields.js';

function a2aAgentCard(context: ScanContext): CheckResult {
  const { a2aCard } = context.resources;
  if (isUsefulJsonDocument(a2aCard, REQUIRED_FIELDS.a2aCard)) {
    return { status: 'pass', evidence: `${a2aCard.requestedUrl} answered with an agent card` };
  }
  if (a2aCard.ok) {
    return {
      status: 'fail',
      evidence: `${describeResponse(a2aCard)} with a body that names no agent and no endpoint`,
    };
  }
  return { status: 'fail', evidence: describeResponse(a2aCard) };
}

export const a2aAgentCardCheck: CheckDefinition<'a2a-agent-card'> = {
  id: 'a2a-agent-card',
  name: 'A2A agent card',
  category: 'protocols',
  bucket: 'emerging',
  weight: 0,
  audiences: ['api_tool_readiness'],
  remediation:
    'Publish an A2A Agent Card at /.well-known/agent-card.json that describes what your agent can do and its endpoints.',
  run: a2aAgentCard,
};
