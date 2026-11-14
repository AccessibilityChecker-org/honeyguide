/**
 * Content checks: once an agent is in, is there real, structured,
 * server-rendered content to read?
 */

import type { HtmlDocument } from '../../html/document.js';
import type { CheckDefinition, CheckResult, ScanContext } from '../types.js';
import { isChallengePage } from '../bot-protection.js';
import { describeResponse } from '../support.js';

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
  const { page } = context;
  if (!page.ok) {
    return { status: 'fail', evidence: `${describeResponse(page)}, so the scanner got no page` };
  }

  const length = context.text.length;
  const hasH1 = context.headings.some((heading) => heading.level === 1);
  if (length >= 500 && hasH1) {
    return {
      status: 'pass',
      evidence: `${page.url} has ${length} characters of text and an H1 in its HTML`,
    };
  }
  if (length >= 500) {
    return {
      status: 'partial',
      evidence: `${page.url} has ${length} characters of text and no H1 in its HTML`,
    };
  }
  if (length >= 200) {
    const missingH1 = hasH1 ? '' : ' and no H1';
    return {
      status: 'partial',
      evidence: `${page.url} has only ${length} characters of text${missingH1} in its HTML`,
    };
  }
  // A short page is only a client-rendering failure if there is client
  // rendering to blame. A complete document with no app shell and no scripts is
  // thin, not broken, and calling it broken both misdirects the fix and
  // suppresses the readable floor that exists for exactly this case.
  const spaRoot = hasSpaMountPoint(context.document);
  const hasScripts = context.document.has('script');
  if (spaRoot || hasScripts) {
    const cause = spaRoot
      ? 'The page has an empty element that a JavaScript app fills.'
      : 'The page loads scripts, so the content can come from JavaScript.';
    return {
      status: 'fail',
      evidence: `${page.url} has ${length} characters of text in its HTML. ${cause}`,
    };
  }
  const missingH1 = hasH1 ? '' : ' and no H1';
  return {
    status: 'partial',
    evidence: `${page.url} has only ${length} characters of text${missingH1} in its HTML, and loads no script`,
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
  const found = `${context.page.url} has ${present.length} of 6 identity signals`;
  if (present.length >= 5) {
    const note = missing.length === 0 ? '' : `. Missing: ${missing.join(', ')}`;
    return { status: 'pass', evidence: `${found}${note}` };
  }
  return {
    status: present.length >= 3 ? 'partial' : 'fail',
    evidence: `${found}. Missing: ${missing.join(', ')}`,
  };
}

function headingHierarchy(context: ScanContext): CheckResult {
  const headings = context.headings;
  const url = context.page.url;
  if (headings.length === 0) {
    return { status: 'fail', evidence: `${url} has no heading in its HTML` };
  }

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
      evidence: `${url} has ${headings.length} headings, one H1 and no skipped level`,
    };
  }
  const problems = [
    h1Count === 0 ? 'no H1' : null,
    h1Count > 1 ? `${h1Count} H1 elements` : null,
    skips > 0 ? `${skips} skipped levels` : null,
  ].filter((problem): problem is string => problem !== null);
  return {
    status: 'partial',
    evidence: `${url} has ${headings.length} headings, with ${problems.join(' and ')}`,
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
  const url = context.page.url;
  if (distinct.size >= 3) {
    return { status: 'pass', evidence: `${url} has the landmarks ${[...distinct].join(', ')}` };
  }
  if (distinct.size >= 1) {
    return {
      status: 'partial',
      evidence: `${url} has only ${distinct.size} of the 4 landmarks: ${[...distinct].join(', ')}`,
    };
  }
  return { status: 'fail', evidence: `${url} has no landmark element in its HTML` };
}

function linkTextQuality(context: ScanContext): CheckResult {
  const texts = context.document
    .links()
    .map((link) => link.text.toLowerCase())
    .filter((text) => text !== '')
    .slice(0, LINK_SAMPLE_LIMIT);
  if (texts.length === 0) {
    return {
      status: 'partial',
      evidence: `${context.page.url} has no link with text in its HTML`,
    };
  }

  const generic = texts.filter((text) => GENERIC_LINK_TEXT.has(text)).length;
  const percent = Math.round((generic / texts.length) * 100);
  const evidence = `${context.page.url}: ${generic} of ${texts.length} sampled links (${percent}%) have generic text such as "read more" or "here"`;
  if (percent <= 5) return { status: 'pass', evidence };
  return { status: percent <= 20 ? 'partial' : 'fail', evidence };
}

function imageAltCoverage(context: ScanContext): CheckResult {
  const images = context.document.elements('img');
  if (images.length === 0) {
    return { status: 'pass', evidence: `${context.page.url} has no <img> element in its HTML` };
  }
  const withAlt = images.filter((image) => image.hasAttr('alt')).length;
  const percent = Math.round((withAlt / images.length) * 100);
  const evidence = `${context.page.url}: ${withAlt} of ${images.length} images (${percent}%) have an alt attribute`;
  if (percent >= 90) return { status: 'pass', evidence };
  return { status: percent >= 50 ? 'partial' : 'fail', evidence };
}

function interiorPagesRender(context: ScanContext): CheckResult {
  const pages = context.interiorPages;
  if (pages.length === 0) {
    return {
      status: 'na',
      evidence: `${context.originHome.url} has no link to another page of the site, so this check does not apply`,
    };
  }

  const verdicts = pages.map((page) => ({
    path: page.url,
    rendered:
      page.response.ok && !isChallengePage(page.response.body) && page.document.text.length >= 300,
  }));
  const good = verdicts.filter((verdict) => verdict.rendered);
  const paths = verdicts.map((verdict) => verdict.path).join(', ');

  if (good.length === verdicts.length) {
    return {
      status: 'pass',
      evidence: `each of the ${verdicts.length} sampled pages has its text in the HTML: ${paths}`,
    };
  }
  const bad = verdicts
    .filter((verdict) => !verdict.rendered)
    .map((verdict) => verdict.path)
    .join(', ');
  if (good.length > 0) {
    return {
      status: 'partial',
      evidence: `${good.length} of ${verdicts.length} sampled pages have their text in the HTML. These pages have little text or gave an error: ${bad}`,
    };
  }
  return {
    status: 'fail',
    evidence: `none of the ${verdicts.length} sampled pages has its text in the HTML: ${bad}`,
  };
}

export const contentChecks: readonly CheckDefinition[] = [
  {
    id: 'server-rendered-content',
    name: 'Content without JavaScript',
    category: 'content',
    bucket: 'core',
    weight: 13,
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
    remediation:
      'Server-side render interior pages, not just the homepage. Sites that render only the front door look fine to a spot-check but strand agents one click in.',
    run: interiorPagesRender,
  },
];
