/** Content checks: does the site serve real, structured, server-rendered content? */

import type { HtmlDocument } from '../../html/document.js';
import { defineChecks } from '../types.js';
import type { CheckResult, ScanContext } from '../types.js';
import { isChallengePage } from '../bot-protection.js';

const SPA_ROOT_IDS: ReadonlySet<string> = new Set(['root', 'app', '__next', '__nuxt']);
const LANDMARK_TAGS = ['main', 'nav', 'header', 'footer'] as const;
const LANDMARK_ROLES: Readonly<Record<string, string>> = {
  main: 'main',
  navigation: 'nav',
  banner: 'header',
  contentinfo: 'footer',
};

const GENERIC_LINK_TEXT: ReadonlySet<string> = new Set([
  'click here',
  'here',
  'link',
  'this',
  'read more',
  'more',
  'learn more',
  'details',
  'view',
  'open',
  'continue',
  'go',
  'see more',
]);

const LINK_SAMPLE_LIMIT = 200;

function hasSpaMountPoint(document: HtmlDocument): boolean {
  for (const element of document.allElements()) {
    if (element.tagName !== 'div' && element.tagName !== 'main') continue;
    const id = element.attr('id');
    if (id !== undefined && SPA_ROOT_IDS.has(id)) return true;
  }
  return false;
}

function serverRenderedContent(context: ScanContext): CheckResult {
  if (!context.page.ok) return { status: 'fail', evidence: 'homepage not fetchable' };

  const length = context.text.length;
  const hasH1 = context.headings.some((heading) => heading.level === 1);
  if (length >= 500 && hasH1) {
    return { status: 'pass', evidence: `${length} chars of server-rendered text with an H1` };
  }
  if (length >= 500) {
    return { status: 'partial', evidence: `${length} chars of text but no H1 in raw HTML` };
  }
  if (length >= 200) {
    const missingH1 = hasH1 ? '' : ', no H1';
    return { status: 'partial', evidence: `only ${length} chars of text in raw HTML${missingH1}` };
  }
  // A short page with no app shell and no scripts is thin, not a client-rendering failure, and the
  // readable floor applies to it.
  const spaRoot = hasSpaMountPoint(context.document);
  const hasScripts = context.document.has('script');
  if (spaRoot || hasScripts) {
    const cause = spaRoot
      ? ' (client-rendered app shell detected)'
      : ' (scripts present: content may arrive after JavaScript)';
    return { status: 'fail', evidence: `${length} chars of visible text in raw HTML${cause}` };
  }
  const missingH1 = hasH1 ? '' : ' and no H1';
  return {
    status: 'partial',
    evidence: `only ${length} chars of visible text in raw HTML, but it is server-rendered with no scripts${missingH1}`,
  };
}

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
  if (present.length >= 5) {
    const note = missing.length === 0 ? '' : ` (missing ${missing.join(', ')})`;
    return { status: 'pass', evidence: `${present.length}/6 identity signals${note}` };
  }
  if (present.length >= 3) {
    return { status: 'partial', evidence: `${present.length}/6: missing: ${missing.join(', ')}` };
  }
  return {
    status: 'fail',
    evidence: `only ${present.length}/6 identity signals present (missing ${missing.join(', ')})`,
  };
}

function headingHierarchy(context: ScanContext): CheckResult {
  const headings = context.headings;
  if (headings.length === 0) return { status: 'fail', evidence: 'no headings in raw HTML' };

  const h1Count = headings.filter((heading) => heading.level === 1).length;
  let skips = 0;
  for (let index = 1; index < headings.length; index += 1) {
    const previous = headings[index - 1];
    const current = headings[index];
    if (previous === undefined || current === undefined) continue;
    if (current.level > previous.level + 1) skips += 1;
  }

  if (h1Count === 1 && skips === 0) {
    return {
      status: 'pass',
      evidence: `${headings.length} headings, single H1, no level skips`,
    };
  }
  const problems = [
    h1Count === 0 ? 'no H1' : null,
    h1Count > 1 ? `${h1Count} H1s` : null,
    skips > 0 ? `${skips} level skips` : null,
  ].filter((problem): problem is string => problem !== null);
  return {
    status: 'partial',
    evidence: `${headings.length} headings but ${problems.join(', ')}`,
  };
}

function semanticLandmarks(context: ScanContext): CheckResult {
  const { document } = context;
  const tags = LANDMARK_TAGS.filter((tag) => document.has(tag));

  const roles = new Set<string>();
  for (const element of document.allElements()) {
    const role = (element.attr('role') ?? '').toLowerCase();
    const mapped = LANDMARK_ROLES[role];
    if (mapped !== undefined) roles.add(mapped);
  }

  const distinct = new Set<string>([...tags, ...roles]);
  const roleNote = roles.size === 0 ? '' : ` (+roles: ${[...roles].join(', ')})`;
  if (distinct.size >= 3) {
    return { status: 'pass', evidence: `landmarks present: ${tags.join(', ')}${roleNote}` };
  }
  if (distinct.size >= 1) {
    return {
      status: 'partial',
      evidence: `only ${distinct.size} landmark(s): ${[...distinct].join(', ')}`,
    };
  }
  return { status: 'fail', evidence: 'no semantic landmarks in raw HTML' };
}

function linkTextQuality(context: ScanContext): CheckResult {
  const texts = context.document
    .links()
    .map((link) => link.text.toLowerCase())
    .filter((text) => text !== '')
    .slice(0, LINK_SAMPLE_LIMIT);
  if (texts.length === 0) {
    return { status: 'partial', evidence: 'no text links found in raw HTML' };
  }

  const generic = texts.filter((text) => GENERIC_LINK_TEXT.has(text)).length;
  const percent = Math.round((generic / texts.length) * 100);
  if (percent <= 5) {
    return { status: 'pass', evidence: `${texts.length} links sampled, ${percent}% generic` };
  }
  if (percent <= 20) {
    return {
      status: 'partial',
      evidence: `${generic}/${texts.length} links have generic text ("read more", "here"…)`,
    };
  }
  return {
    status: 'fail',
    evidence: `${generic}/${texts.length} (${percent}%) links have generic text`,
  };
}

function imageAltCoverage(context: ScanContext): CheckResult {
  const images = context.document.elements('img');
  if (images.length === 0) {
    return { status: 'pass', evidence: 'no <img> elements in raw HTML' };
  }
  const withAlt = images.filter((image) => image.hasAttr('alt')).length;
  const percent = Math.round((withAlt / images.length) * 100);
  const evidence = `${withAlt}/${images.length} images carry alt (${percent}%)`;
  if (percent >= 90) return { status: 'pass', evidence };
  if (percent >= 50) return { status: 'partial', evidence };
  return { status: 'fail', evidence: `only ${evidence}` };
}

function interiorPagesRender(context: ScanContext): CheckResult {
  const pages = context.interiorPages;
  if (pages.length === 0) {
    return { status: 'na', evidence: 'no same-origin interior links found on the homepage' };
  }

  const verdicts = pages.map((page) => ({
    path: pathOf(page.url),
    rendered:
      page.response.ok && !isChallengePage(page.response.body) && page.document.text.length >= 300,
  }));
  const good = verdicts.filter((verdict) => verdict.rendered);
  const paths = verdicts.map((verdict) => verdict.path).join(', ');

  if (good.length === verdicts.length) {
    return {
      status: 'pass',
      evidence: `all ${verdicts.length} sampled interior pages are server-rendered (${paths})`,
    };
  }
  const bad = verdicts
    .filter((verdict) => !verdict.rendered)
    .map((verdict) => verdict.path)
    .join(', ');
  if (good.length > 0) {
    return {
      status: 'partial',
      evidence: `${good.length}/${verdicts.length} sampled interior pages render without JS: thin or blocked: ${bad}`,
    };
  }
  return {
    status: 'fail',
    evidence: `none of ${verdicts.length} sampled interior pages carry server-rendered content (${bad})`,
  };
}

function pathOf(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return url;
  }
}

export const contentChecks = defineChecks([
  {
    id: 'server-rendered-content',
    name: 'Content without JavaScript',
    category: 'content',
    bucket: 'core',
    weight: 13,
    audiences: ['browser_agent_usability'],
    remediation:
      'The HTML your server sends does not carry the page. Make sure the initial response already contains the main content and an H1: render it on the server (SSR or prerendering) if it currently waits on JavaScript, or put the substance an agent needs into the markup if the page is simply thin.',
    run: serverRenderedContent,
  },
  {
    id: 'document-metadata',
    name: 'Identity metadata complete',
    category: 'content',
    bucket: 'core',
    weight: 5,
    audiences: ['ai_search_visibility'],
    remediation:
      'Set a descriptive <title>, html lang, meta description, a canonical URL, and og:image plus og:type. Agents use these six signals for entity resolution and attribution.',
    run: documentMetadata,
  },
  {
    id: 'heading-hierarchy',
    name: 'Heading hierarchy',
    category: 'content',
    bucket: 'core',
    weight: 4,
    audiences: ['browser_agent_usability'],
    remediation:
      'Use exactly one H1 and do not skip levels (H2 to H4). Agents reconstruct your page outline from headings.',
    run: headingHierarchy,
  },
  {
    id: 'semantic-landmarks',
    name: 'Semantic landmarks',
    category: 'content',
    bucket: 'core',
    weight: 4,
    audiences: ['browser_agent_usability'],
    remediation:
      'Wrap page regions in <main>, <nav>, <header>, <footer> (or ARIA landmark roles). Landmarks are how agents orient before acting.',
    run: semanticLandmarks,
  },
  {
    id: 'link-text-quality',
    name: 'Descriptive link text',
    category: 'content',
    bucket: 'core',
    weight: 4,
    audiences: ['browser_agent_usability'],
    remediation:
      'Replace "click here" and "learn more" links with text naming the destination. An agent scanning the link list must know where each one goes.',
    run: linkTextQuality,
  },
  {
    id: 'img-alt-coverage',
    name: 'Image alt coverage',
    category: 'content',
    bucket: 'core',
    weight: 4,
    audiences: ['browser_agent_usability'],
    remediation:
      'Give informative images an alt attribute (empty alt="" for decorative ones). Agents cannot see pixels they are not told about.',
    run: imageAltCoverage,
  },
  {
    id: 'interior-pages-render',
    name: 'Interior pages are server-rendered',
    category: 'content',
    bucket: 'extended',
    weight: 2,
    audiences: ['browser_agent_usability'],
    remediation:
      'Server-side render interior pages, not just the homepage. Sites that render only the front door look fine to a spot-check but strand agents one click in.',
    run: interiorPagesRender,
  },
]);
