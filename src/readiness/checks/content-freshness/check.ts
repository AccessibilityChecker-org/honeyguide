import type { CheckDefinition, CheckResult, ScanContext } from '../../types.js';

/**
 * A freshness value must parse and be a plausible date: a template can write `dateModified:
 * "0000"`. A date before the web, or more than one year ahead, does not count.
 */
function isDateLike(value: string | undefined): boolean {
  if (value === undefined) return false;
  const trimmed = value.trim();
  if (trimmed === '' || !/\d{4}/.test(trimmed)) return false;
  const parsed = Date.parse(normaliseDate(trimmed));
  if (Number.isNaN(parsed)) return false;
  const year = new Date(parsed).getUTCFullYear();
  return year >= 1995 && year <= new Date().getUTCFullYear() + 1;
}

/** HTML allows a year or a year and month alone, which `Date.parse` rejects. */
function normaliseDate(value: string): string {
  if (/^\d{4}$/.test(value)) return `${value}-01-01`;
  if (/^\d{4}-\d{2}$/.test(value)) return `${value}-01`;
  return value;
}

function contentFreshness(context: ScanContext): CheckResult {
  const { document } = context;
  const modifiedMeta =
    document.metaByProperty('article:modified_time') ?? document.metaByProperty('og:updated_time');
  // A header or meta tag with an empty or invalid value is not a freshness signal.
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
