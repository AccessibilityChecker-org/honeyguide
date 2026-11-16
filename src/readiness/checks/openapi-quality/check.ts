import type { CheckDefinition, CheckResult, ScanContext } from '../../types.js';
import { tooLargeToCheck, unvalidatedNote } from '../shared.js';

const OPERATION_ID_TARGET = 90;

const DESCRIPTION_TARGET = 80;

const TYPED_ERROR_TARGET = 50;

function openapiQuality(context: ScanContext): CheckResult {
  const spec = context.openapi;
  if (spec === null) {
    return (
      tooLargeToCheck(context) ?? {
        status: 'na',
        evidence: 'the scanner parsed no OpenAPI document, so this check does not apply',
      }
    );
  }
  if (spec.operationCount === 0) {
    return { status: 'fail', evidence: `${spec.url} has no operations` };
  }

  const unvalidated = unvalidatedNote(spec, '; ');
  const problems: string[] = [];
  if (spec.validationProblem !== null) {
    // A generated client or the tool loader of an agent refuses the document.
    problems.push(`the document is not valid OpenAPI: ${spec.validationProblem}`);
  }
  if (spec.operationIdPercent < OPERATION_ID_TARGET) {
    problems.push(`only ${spec.operationIdPercent}% of the operations have an operationId`);
  }
  if (spec.duplicateOperationIds.length > 0) {
    // An operationId must be unique: a duplicate makes generated clients collide.
    const listed = spec.duplicateOperationIds.slice(0, 3).join(', ');
    problems.push(`more than one operation has the operationId ${listed}`);
  }
  if (spec.describedPercent < DESCRIPTION_TARGET) {
    problems.push(`only ${spec.describedPercent}% of the operations have a description`);
  }
  if (spec.typedErrorPercent < TYPED_ERROR_TARGET) {
    problems.push(
      `only ${spec.typedErrorPercent}% of the operations have a 4xx or 5xx response with a body schema`,
    );
  }

  if (problems.length === 0) {
    return {
      status: 'pass',
      evidence: `${spec.url} has ${spec.operationCount} operations: ${spec.operationIdPercent}% have an operationId of their own, ${spec.describedPercent}% have a description, and ${spec.typedErrorPercent}% have a 4xx or 5xx response with a body schema${unvalidated}`,
    };
  }
  return {
    status: problems.length === 1 ? 'partial' : 'fail',
    evidence: `${spec.url}: ${problems.join('; ')}${unvalidated}`,
  };
}

export const openapiQualityCheck: CheckDefinition<'openapi-quality'> = {
  id: 'openapi-quality',
  name: 'API spec is agent-callable',
  category: 'protocols',
  bucket: 'extended',
  weight: 2,
  audiences: ['api_tool_readiness'],
  remediation:
    'The OpenAPI document does not describe its operations well. Give each operation its own operationId and a description, and put the error responses (4xx and 5xx) in the document with a schema.',
  run: openapiQuality,
};
