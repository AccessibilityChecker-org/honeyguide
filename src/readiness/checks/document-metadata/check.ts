import type { CheckDefinition, CheckResult, ScanContext } from '../../scan-types.js';

function documentMetadata(context: ScanContext): CheckResult {
  const { document } = context;
  const description = document.metaByName('description') ?? '';
  const signals: readonly (readonly [boolean, string])[] = [
    [(document.title ?? '') !== '', 'title'],
    [/^[a-z]{2}/i.test(document.lang ?? ''), 'lang'],
    [description.length >= 20, 'description'],
    [document.linkRels('canonical').length > 0, 'canonical'],
    [document.metaByProperty('og:image') !== undefined, 'og:image'],
    [document.metaByProperty('og:type') !== undefined, 'og:type'],
  ];

  const present = signals.filter(([ok]) => ok).map(([, name]) => name);
  const missing = signals.filter(([ok]) => !ok).map(([, name]) => name);
  const found = `${context.page.url} has ${present.length} of ${signals.length} identity signals`;
  if (present.length >= 5) {
    const note = missing.length === 0 ? '' : `. Missing: ${missing.join(', ')}`;
    return { status: 'pass', evidence: `${found}${note}` };
  }
  return {
    status: present.length >= 3 ? 'partial' : 'fail',
    evidence: `${found}. Missing: ${missing.join(', ')}`,
  };
}

export const documentMetadataCheck: CheckDefinition<'document-metadata'> = {
  id: 'document-metadata',
  name: 'Identity metadata complete',
  category: 'content',
  bucket: 'core',
  weight: 5,
  audiences: ['ai_search_visibility'],
  remediation:
    'Set a <title> that describes the page, the lang attribute on html, a meta description and a canonical URL. Also set og:image and og:type. An agent uses these six signals to identify the page and to name its source.',
  run: documentMetadata,
};
