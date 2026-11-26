import type { CheckDefinition, CheckResult, ScanContext } from '../../types.js';

const CONTEXT_BUDGET_CHARS = 100_000;

/** The size of a page in tokens, at four characters for each token. */
function approximateTokens(chars: number): string {
  const tokens = Math.round(chars / 4);
  return tokens < 1000 ? `${tokens}` : `${Math.round(tokens / 100) / 10}K`;
}

function contextBudget(context: ScanContext): CheckResult {
  const pages = [
    { url: context.page.url, length: context.text.length },
    ...context.interiorPages
      .filter((page) => page.response.ok)
      .map((page) => ({ url: page.url, length: page.document.text.length })),
  ].filter((page) => page.length > 0);
  const lengths = pages.map((page) => page.length);

  if (lengths.length === 0) {
    return {
      status: 'na',
      evidence:
        'the scanner found no text to measure (see server-rendered-content), so this check does not apply',
    };
  }
  const largest = Math.max(...lengths);
  const largestUrl = pages.find((page) => page.length === largest)?.url ?? context.page.url;
  const size = approximateTokens(largest);
  if (largest <= CONTEXT_BUDGET_CHARS) {
    return {
      status: 'pass',
      evidence: `the scanner measured ${lengths.length} page(s). The largest, ${largestUrl}, has approximately ${size} tokens of text, which a model can read in one pass`,
    };
  }
  return {
    status: 'partial',
    evidence: `the scanner measured ${lengths.length} page(s). The largest, ${largestUrl}, has approximately ${size} tokens of text, which is more than a model can read in one pass`,
  };
}

export const contextBudgetCheck: CheckDefinition<'context-budget'> = {
  id: 'context-budget',
  name: 'Pages are readable in one pass',
  category: 'machine-content',
  bucket: 'extended',
  weight: 1,
  audiences: ['browser_agent_usability'],
  remediation:
    'This page is too long for a model to read in one pass. Divide a very long reference page into smaller pages with links between them. A model does not read the text after approximately 100,000 characters.',
  run: contextBudget,
};
