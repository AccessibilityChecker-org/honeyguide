import type { CheckDefinition, CheckResult, ScanContext } from '../../scan-types.js';
import { isPlausibleDate } from '../../analysis/json-ld.js';

function isDateLike(value: string | undefined): boolean {
  return value !== undefined && isPlausibleDate(value);
}

function contentFreshness(context: ScanContext): CheckResult {
  const { document } = context;
  const modifiedMeta =
    document.metaByProperty('article:modified_time') ?? document.metaByProperty('og:updated_time');
  const signals = [
    isDateLike(context.page.headers.text('last-modified')) ? 'a Last-Modified header' : null,
    isDateLike(modifiedMeta) ? 'a modified-time meta tag' : null,
    context.jsonLd.hasDateModified ? 'dateModified in JSON-LD' : null,
    document.elements('time').some((element) => isDateLike(element.attr('datetime')))
      ? 'a <time datetime> element'
      : null,
  ].filter((signal): signal is string => signal !== null);

  const url = context.page.url;
  if (signals.length > 0) {
    return { status: 'pass', evidence: `${url} has ${signals.join(', ')}` };
  }
  return {
    status: 'fail',
    evidence: `${url} has no date of its last change that a machine can read`,
  };
}

export const contentFreshnessCheck: CheckDefinition<'content-freshness'> = {
  id: 'content-freshness',
  name: 'Content freshness signals',
  category: 'machine-content',
  bucket: 'extended',
  weight: 1,
  audiences: ['ai_search_visibility'],
  remediation:
    'Give the date of the last change: a Last-Modified header, an article:modified_time or og:updated_time meta tag, or dateModified in JSON-LD. Agents rate a source with no date, or with an old date, lower.',
  run: contentFreshness,
};
