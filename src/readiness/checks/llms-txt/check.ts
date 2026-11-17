import type { CheckDefinition, CheckResult, ScanContext } from '../../scan-types.js';
import { describeMissing, describeResponse, looksLikeText } from '../../analysis/responses.js';
import { byteLength } from '../shared.js';

const LLMS_PLACEHOLDER_CHARS = 100;

function llmsTxt(context: ScanContext): CheckResult {
  const { llms, llmsFull } = context.resources;
  if (llms.ok && looksLikeText(llms)) {
    const trimmed = llms.body.trim();
    if (trimmed.length < LLMS_PLACEHOLDER_CHARS) {
      return {
        status: 'partial',
        evidence: `${llms.requestedUrl} has only ${trimmed.length} characters, which is too short for a guide`,
      };
    }
    return {
      status: 'pass',
      evidence: `${llms.requestedUrl} answered with ${byteLength(llms.body)} bytes of text`,
    };
  }
  if (llmsFull.ok && looksLikeText(llmsFull)) {
    return {
      status: 'partial',
      evidence: `${llmsFull.requestedUrl} answered with text, and ${describeMissing(llms, 'a text file')}`,
    };
  }
  // Not "HTTP 200": a single-page app can answer /llms.txt with its HTML shell.
  if (llms.ok) {
    return {
      status: 'fail',
      evidence: `${llms.requestedUrl} answered with an HTML page, not with a text file`,
    };
  }
  return { status: 'fail', evidence: describeResponse(llms) };
}

export const llmsTxtCheck: CheckDefinition<'llms-txt'> = {
  id: 'llms-txt',
  name: 'llms.txt guide',
  category: 'machine-content',
  bucket: 'extended',
  weight: 3,
  audiences: ['ai_search_visibility'],
  remediation:
    'Publish /llms.txt: a short Markdown file for language models that states what your site offers and where.',
  run: llmsTxt,
};
