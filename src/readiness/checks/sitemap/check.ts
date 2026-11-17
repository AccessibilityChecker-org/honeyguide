import type { CheckDefinition, CheckResult, ScanContext, SitemapReport } from '../../scan-types.js';

/** The host of the final homepage URL, when it is not the typed host. The evidence names it. */
function landedHost(context: ScanContext): string | null {
  const landed = new URL(context.finalOrigin).host;
  return landed === new URL(context.origin).host ? null : landed;
}

function robotsFile(context: ScanContext): string {
  const host = landedHost(context);
  return host === null ? 'robots.txt' : `${host}/robots.txt`;
}

function sitemapDiscoverable(context: ScanContext): CheckResult {
  const { sitemap } = context;
  // A sitemap request that the budget or the URL policy refused is no evidence.
  if (sitemap.incomplete) context.access.note();
  const file = robotsFile(context);
  if (sitemap.source === null) return unreadSitemap(sitemap, file);

  const where = `${sitemap.source}${sitemap.isIndex ? ' (a sitemap index)' : ''}`;
  const listed = gradeListedUrls(sitemap, where);
  if (listed !== null) return listed;

  const answered = `${sitemap.samples.length} of ${sitemap.samples.length} sampled URLs answer`;
  if (sitemap.sourceDeclared) {
    return { status: 'pass', evidence: `declared in ${file}: ${where}, ${answered}` };
  }
  const declared =
    sitemap.problems.length > 0
      ? `; ${sitemap.problems.join('; ')}`
      : ` and not declared in ${file}`;
  return { status: 'partial', evidence: `${where} is readable, ${answered}${declared}` };
}

function gradeListedUrls(sitemap: SitemapReport, where: string): CheckResult | null {
  if (sitemap.urls.length === 0) {
    // For an index, the problems say why its child sitemaps gave no URLs.
    const reasons = sitemap.problems.length > 0 ? `: ${sitemap.problems.join('; ')}` : '';
    return { status: 'partial', evidence: `${where} lists no URLs${reasons}` };
  }
  if (sitemap.samples.length === 0) {
    return { status: 'partial', evidence: `${where} lists no URLs on this site` };
  }
  const dead = sitemap.samples.filter((sample) => !sample.ok);
  if (dead.length === 0) return null;
  const urls = dead.map((sample) => `${sample.url} (${sample.status})`).join(', ');
  return {
    status: 'partial',
    evidence: `${where}: ${dead.length} of ${sitemap.samples.length} sampled URLs did not answer: ${urls}`,
  };
}

function unreadSitemap(sitemap: SitemapReport, file: string): CheckResult {
  const reasons = sitemap.problems.join('; ');
  // A gzip sitemap is a real sitemap that the scanner cannot open.
  if (sitemap.compressed) {
    return { status: 'partial', evidence: `sitemap found but not read: ${reasons}` };
  }
  const declared =
    sitemap.declared.length > 0
      ? `${file} declares ${sitemap.declared.length} sitemap(s), but none could be read`
      : `no Sitemap: line in ${file}`;
  return { status: 'fail', evidence: `${declared}: ${reasons}` };
}

export const sitemapCheck: CheckDefinition<'sitemap'> = {
  id: 'sitemap',
  name: 'XML sitemap discoverable',
  category: 'discovery',
  bucket: 'core',
  weight: 4,
  audiences: ['ai_search_visibility'],
  remediation:
    'Publish an XML sitemap, and declare it in robots.txt with a `Sitemap:` line. List only URLs that answer, so that an agent can find your pages without a crawl.',
  run: sitemapDiscoverable,
};
