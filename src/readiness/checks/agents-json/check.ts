import type { CheckDefinition, CheckResult, ScanContext } from '../../scan-types.js';
import { isUsefulJsonDocument } from '../../analysis/json.js';
import { describeResponse } from '../../analysis/responses.js';
import { REQUIRED_FIELDS } from '../../required-fields.js';

function agentsJson(context: ScanContext): CheckResult {
  const { agentsJson: response } = context.resources;
  if (isUsefulJsonDocument(response, REQUIRED_FIELDS.agentsJson)) {
    return {
      status: 'pass',
      evidence: `${response.requestedUrl} answered with an agents.json document`,
    };
  }
  if (response.ok) {
    return {
      status: 'fail',
      evidence: `${describeResponse(response)} with a body that declares no flow and no action`,
    };
  }
  return { status: 'fail', evidence: describeResponse(response) };
}

export const agentsJsonCheck: CheckDefinition<'agents-json'> = {
  id: 'agents-json',
  name: 'agents.json manifest',
  category: 'protocols',
  bucket: 'emerging',
  weight: 0,
  audiences: ['api_tool_readiness'],
  remediation:
    'Publish /.well-known/agents.json, which connects the goals of an agent to the flows of your API.',
  run: agentsJson,
};
