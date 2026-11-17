import type { GuidanceEntry } from '../../report.js';

export const openapiSpecGuidance: GuidanceEntry = {
  problem:
    'Your API has no description that a machine can read, so an agent uses the website and not the API',
  standards: ['OpenAPI 3.1'],
  meaning:
    'You have an API, and it has no description that a machine can read. An agent then uses your website with a browser, where one API call was sufficient. This is slower for the customer, puts more load on your servers, and fails more frequently.',
  steps: [
    'Publish an OpenAPI document at /openapi.json or /.well-known/openapi.json.',
    'Or name it in a Link header on the homepage: Link: </api/spec.json>; rel="service-desc".',
    'Describe the operations that an external caller must use, and not your full internal API.',
    'Link to the document from llms.txt and AGENTS.md, so that an agent can find it.',
  ],
  good: {
    label: 'An operation that an agent can call',
    lang: 'json',
    code: `{
  "openapi": "3.1.0",
  "info": { "title": "Example API", "version": "1.0.0" },
  "paths": {
    "/doctors": {
      "get": {
        "operationId": "searchDoctors",
        "summary": "Search doctors by specialty and location",
        "parameters": [
          { "name": "specialty", "in": "query", "schema": { "type": "string" } }
        ]
      }
    }
  }
}`,
  },
  docs: { label: 'OpenAPI specification', url: 'https://spec.openapis.org/oas/latest.html' },
};
