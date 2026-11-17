import type { GuidanceEntry } from '../../report.js';

export const openapiQualityGuidance: GuidanceEntry = {
  problem:
    'The OpenAPI document does not describe its operations well, so an agent does not call them',
  standards: ['OpenAPI 3.1'],
  meaning:
    'An agent reads each operation of an OpenAPI document as the definition of a tool. An operation without an operationId or a clear description is a tool with no name and no purpose for the model. A model does not call a tool that it cannot identify.',
  steps: [
    'Give each operation an operationId that does not change.',
    'Write a summary that says what the call does and when to use it.',
    'Describe the parameters and give examples. An example tells a model more than a type.',
  ],
  bad: {
    label: 'A valid document that an agent cannot use as a tool',
    lang: 'json',
    code: '{\n  "/doctors": { "get": { "responses": { "200": { "description": "OK" } } } }\n}',
  },
};
