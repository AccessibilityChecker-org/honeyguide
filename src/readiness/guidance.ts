/**
 * Fix guidance for the readiness checks: what is wrong, why an agent needs it,
 * and how to correct it.
 *
 * `remediation` on each check is one sentence. That is enough to score a site,
 * and not enough to correct one. This catalog has the longer form:
 *
 *   problem   one sentence that states what is wrong, for the heading of a work list
 *   meaning   why an agent needs it, in plain words
 *   steps     the correction, in order
 *   good/bad  samples to copy, so that a reader can compare them with the site
 *   docs      the specification
 *   standards the published specifications that the check measures against
 *   wcag      the accessibility criterion, on the checks that test the same thing
 *
 * The catalog is apart from the check definitions, so that the check files
 * hold only logic. `honeyguide/readiness` exports it, so a consumer can build a
 * reference table without a scan.
 *
 * A test makes sure that each check id has an entry here and that each entry
 * has a check.
 *
 * The texts are in Simplified Technical English: short sentences, literal
 * words and no figures of speech, so that a translation keeps the meaning.
 */

import type { GuidanceEntry } from './types.js';

export const GUIDANCE: Readonly<Record<string, GuidanceEntry>> = {
  // --- discovery ---------------------------------------------------------
  'http-accessibility': {
    problem: 'Your homepage does not answer a plain HTTP request with a page',
    standards: ['RFC 9110'],
    meaning:
      'Each agent first requests your homepage with a plain HTTP request. If that request fails, gets no answer in time, or gets an error status, most agents do not try again. The agent then reports that it cannot reach your site.',
    steps: [
      'Make sure that the domain without a path answers a GET request with status 200. One redirect to your main host is also correct.',
      'Test the response from a network that is not yours, and without the cache of your CDN.',
      'Keep the time to the first byte below 2 seconds. Some agents stop a request to a slower site.',
    ],
    good: {
      label: 'A correct first response',
      lang: 'http',
      code: `GET / HTTP/1.1
Host: example.com

HTTP/1.1 200 OK
Content-Type: text/html; charset=utf-8`,
    },
  },

  'agent-ua-reachability': {
    problem: 'Your site blocks or challenges requests from AI agents',
    standards: ['robots.txt', 'RFC 9309'],
    meaning:
      'Bot protection that blocks each client without the user agent of a browser also blocks the assistants that your customers use. You get the page, and the assistant gets a challenge page. You cannot see this problem from your own browser.',
    steps: [
      'Allow the published assistant agents in your WAF: ChatGPT-User, Claude-User, Perplexity-User and the others that you want to serve.',
      'If their traffic is too high, set a rate limit for them. Do not block them.',
      'Test with curl and the user agent of an agent, from an address that is not in your network.',
    ],
    good: {
      label: 'A test that you can run',
      lang: 'bash',
      code: 'curl -sI -A "Mozilla/5.0 (compatible; Claude-User/1.0)" https://example.com | head -1',
    },
  },

  'ai-crawler-access': {
    problem: 'robots.txt disallows AI crawlers',
    partialProblem: 'The site has no robots.txt, so it declares no crawler policy',
    standards: ['robots.txt', 'RFC 9309'],
    meaning:
      'An agent reads robots.txt before it reads a page. A rule that disallows all crawlers, or a rule that names the AI crawlers, removes your site from the answers of assistants. This includes answers about your own products.',
    steps: [
      'Decide which crawlers you want to allow. A block is a valid decision when you make it on purpose.',
      'Remove each Disallow rule for an agent that you did not intend to block.',
      'Keep the Sitemap line. A crawler finds the other pages of the site through it.',
    ],
    good: {
      label: 'A robots.txt that allows assistants',
      lang: 'text',
      code: `User-agent: *
Allow: /

Sitemap: https://example.com/sitemap.xml`,
    },
    bad: {
      label: 'A block that the owner did not intend',
      lang: 'text',
      code: `User-agent: ChatGPT-User
Disallow: /

User-agent: Claude-User
Disallow: /`,
    },
    docs: { label: 'robots.txt specification', url: 'https://www.rfc-editor.org/rfc/rfc9309.html' },
  },

  sitemap: {
    problem: 'The site has no XML sitemap, so an agent finds only the pages that have links',
    standards: ['sitemaps.org', 'robots.txt'],
    meaning:
      'A sitemap tells an agent which pages the site has. Without a sitemap, the agent finds only the pages that it can reach through links. On a site that builds its links with JavaScript, that can be the homepage only.',
    steps: [
      'Publish an XML sitemap, and declare it in robots.txt.',
      'Include a lastmod date for each URL. An agent uses the date to decide if it must read the page again.',
      'Use a sitemap index when the sitemap has more than 50,000 URLs.',
    ],
    good: {
      label: 'A sitemap entry with the date of the last change',
      lang: 'xml',
      code: `<url>
  <loc>https://example.com/products/widget</loc>
  <lastmod>2026-08-14</lastmod>
</url>`,
    },
    docs: { label: 'sitemaps.org protocol', url: 'https://www.sitemaps.org/protocol.html' },
  },

  'agent-friendly-404': {
    problem: 'A missing page answers with status 200, so an agent reads the error page as content',
    standards: ['RFC 9110'],
    meaning:
      'When a missing page answers with status 200 and the text "not found", the agent gets no error. It reads the error page as your content, and it can report the text of that page as a fact about your site.',
    steps: [
      'Answer with status 404 for a page that does not exist. Do not answer with status 200 and an error page.',
      'Answer with status 410 for a page that you removed on purpose.',
      'Put a search field and some links on the error page, so that a visitor can continue.',
    ],
    good: {
      label: 'A correct response for a missing page',
      lang: 'http',
      code: `HTTP/1.1 404 Not Found
Content-Type: text/html; charset=utf-8`,
    },
    bad: {
      label: 'A missing page that answers with status 200',
      lang: 'http',
      code: `HTTP/1.1 200 OK

<h1>Sorry, we couldn't find that page</h1>`,
    },
  },

  'meta-robots-indexable': {
    problem: 'A noindex rule keeps your homepage out of each index',
    standards: ['robots meta', 'RFC 9309'],
    meaning:
      'A noindex rule on your homepage tells each crawler not to index the page. This includes the crawlers that build the indexes from which AI assistants answer. The rule often stays after a move from a test environment, and it can stay for months before a person sees it.',
    steps: [
      'Remove each robots meta tag with noindex or nofollow from the pages that you want in an index.',
      'Examine the X-Robots-Tag response header too. It has the same effect, and it is not in the HTML.',
      'Use noindex only for pages that must stay private.',
    ],
    good: {
      label: 'A page that a crawler can index',
      lang: 'html',
      code: '<meta name="robots" content="index, follow">',
    },
    bad: {
      label: 'A page that no assistant can find',
      lang: 'html',
      code: '<meta name="robots" content="noindex, nofollow">',
    },
  },

  'redirect-hygiene': {
    problem: 'A page that only redirects uses the steps that an agent has for a task',
    standards: ['RFC 9110'],
    meaning:
      'An agent has a limited number of steps for a task. Each redirect is one request, and so is each page that only sends the visitor to another page. The agent then has fewer requests left to read your content.',
    steps: [
      'Redirect directly to the final URL, with no URL between them.',
      'Use status 301 for a permanent move, so that a client keeps the new address.',
      'Remove each page that has only a meta refresh or a JavaScript redirect.',
    ],
    good: {
      label: 'One permanent redirect',
      lang: 'http',
      code: `HTTP/1.1 301 Moved Permanently
Location: https://example.com/products/widget`,
    },
    bad: {
      label: 'A redirect in the page, which an agent can fail to follow',
      lang: 'html',
      code: '<meta http-equiv="refresh" content="0; url=/products/widget">',
    },
  },
  // --- content -----------------------------------------------------------
  'server-rendered-content': {
    problem: 'The page has no content until JavaScript runs, and many agents do not run it',
    partialProblem: 'The page has very little text for an agent to use',
    standards: [],
    meaning:
      'Many agents read the HTML that your server sends and do not run your JavaScript. If the page has no content before the script runs, those agents get an empty page. They then conclude that the page has no information. A page that the server sends complete, but with almost no text, gives them the same result.',
    steps: [
      'Put the important content in the HTML that the server sends: headings, prices, product names and body text.',
      'If the content now comes from a script, render it on the server or at build time. Let the script add to that HTML, and not replace it.',
      'Test with JavaScript off, or with curl, and read the HTML that comes back.',
    ],
    good: {
      label: 'Content in the HTML that the server sends',
      lang: 'html',
      code: `<main>
  <h1>Blue Widget</h1>
  <p class="price">£24.00</p>
</main>`,
    },
    bad: {
      label: 'No content until the script runs',
      lang: 'html',
      code: `<div id="root"></div>
<script src="/app.js"></script>`,
    },
  },

  'document-metadata': {
    problem: 'The page does not have a complete title, description and canonical URL',
    standards: ['HTML', 'WCAG 2.4.2'],
    meaning:
      'An agent uses the title, the description and the canonical URL to decide what a page is, and which copy of it is the original. When these are missing, or equal on many pages, an agent cannot tell your pages apart. It can then select the page of another site.',
    steps: [
      'Give each page its own title element that names the subject of the page.',
      'Write a meta description that describes that page, and not the company.',
      'Set a canonical link, so that copies point to the page that you want an agent to cite.',
    ],
    good: {
      label: 'Sufficient data to identify the page',
      lang: 'html',
      code: `<title>Blue Widget, Example Store</title>
<meta name="description" content="A blue widget, 40mm, in stock.">
<link rel="canonical" href="https://example.com/products/widget">`,
    },
    wcag: {
      criterion: '2.4.2',
      name: 'Page Titled',
      level: 'A',
      axeRules: ['document-title'],
      why: 'The title is the first item that tells a screen reader user and an agent which page this is.',
    },
  },

  'heading-hierarchy': {
    problem: 'The headings do not make an outline, so an agent cannot find the parts of the page',
    standards: ['HTML', 'WCAG 1.3.1'],
    meaning:
      'An agent uses the headings as the outline of a page. From the outline, it finds which part answers the question that it has. A page with no H1, or with an H4 directly after an H1, gives the agent no outline.',
    steps: [
      'Use one H1 on each page, and let it name the subject of the page.',
      'Do not skip a level: put an H2 below an H1, and an H3 below an H2.',
      'Use headings for the structure, and CSS for the size of the text.',
    ],
    good: {
      label: 'A correct outline',
      lang: 'html',
      code: `<h1>Find a doctor</h1>
  <h2>Primary care</h2>
    <h3>Accepting new patients</h3>`,
    },
    bad: {
      label: 'A title that is not a heading, and a skipped level',
      lang: 'html',
      code: `<div class="page-title">Find a doctor</div>
<h4>Primary care</h4>`,
    },
    wcag: {
      criterion: '1.3.1',
      name: 'Info and Relationships',
      level: 'A',
      axeRules: ['heading-order', 'page-has-heading-one', 'empty-heading'],
      why: 'A screen reader and an agent use the headings to find the parts of a page.',
    },
  },

  'semantic-landmarks': {
    problem: 'The page has no landmarks, so an agent cannot tell the content from the navigation',
    standards: ['HTML', 'ARIA', 'WCAG 1.3.1'],
    meaning:
      'Landmarks tell an agent which part of the page is the content, and which parts are the navigation, the header and the footer. Without landmarks, the agent must guess. It then frequently reads the menu as the content of the page.',
    steps: [
      'Put the content of the page in one main element.',
      'Use header, nav and footer for the parts of the page that are not its content.',
      'Give each landmark that occurs more than once its own accessible name.',
    ],
    good: {
      label: 'A page that marks its content',
      lang: 'html',
      code: `<header>…</header>
<nav aria-label="Primary">…</nav>
<main>
  <h1>Find a doctor</h1>
</main>
<footer>…</footer>`,
    },
    bad: {
      label: 'A page with div elements only',
      lang: 'html',
      code: `<div class="header">…</div>
<div class="content">…</div>`,
    },
    wcag: {
      criterion: '1.3.1',
      name: 'Info and Relationships',
      level: 'A',
      axeRules: ['region', 'landmark-one-main', 'landmark-unique'],
      why: 'Landmarks name the regions of a page. Without them, a screen reader user and an agent must guess where each part is.',
    },
  },

  'link-text-quality': {
    problem: 'The link texts do not name their targets, so an agent cannot select a link',
    standards: ['WCAG 2.4.4'],
    meaning:
      'An agent decides which link to follow from the text of the link only. It does not see the page around the link. "Click here" and "Read more" do not name a target, so the agent guesses, or it does not follow the link.',
    steps: [
      'Write a link text that names the target without the text around it.',
      'Do not use a URL or the word "here" as the full text of a link.',
      'If the design needs a short text, add an aria-label with the full meaning.',
    ],
    good: {
      label: 'A link text that names its target',
      lang: 'html',
      code: '<a href="/doctors/primary-care">Browse primary care doctors</a>',
    },
    bad: {
      label: 'A link text with no meaning of its own',
      lang: 'html',
      code: '<a href="/doctors/primary-care">Click here</a>',
    },
    wcag: {
      criterion: '2.4.4',
      name: 'Link Purpose (In Context)',
      level: 'A',
      axeRules: ['link-name', 'link-in-text-block'],
      why: '"Click here" does not tell a screen reader user or an agent where the link goes.',
    },
  },

  'img-alt-coverage': {
    problem: 'Images have no alternative text, so an agent does not get their information',
    standards: ['HTML', 'WCAG 1.1.1'],
    meaning:
      'An image with no alternative text gives no information to a reader that cannot see it. When the image is a product photo, a chart or a button, the agent does not get the information that the image shows.',
    steps: [
      'Describe the information that the image gives, and not only the objects in it.',
      'Use alt="" for an image that is only decoration, so that a reader skips it on purpose.',
      'Do not omit the alt attribute. Without it, a reader must guess what the image is.',
    ],
    good: {
      label: 'An image with information, and an image for decoration',
      lang: 'html',
      code: `<img src="/widget.jpg" alt="Blue widget, 40mm, shown from the front">
<img src="/divider.svg" alt="">`,
    },
    bad: {
      label: 'An image with a file name and no description',
      lang: 'html',
      code: '<img src="/IMG_2841.jpg">',
    },
    wcag: {
      criterion: '1.1.1',
      name: 'Non-text Content',
      level: 'A',
      axeRules: ['image-alt', 'input-image-alt', 'area-alt'],
      why: 'An image with no alternative text gives no information to a reader that cannot see it.',
    },
  },

  'interior-pages-render': {
    problem: 'The other pages have no content without JavaScript, but the homepage has',
    standards: [],
    meaning:
      'Frequently, the server renders the homepage and not the pages that the homepage links to. The agent can read the homepage. It then gets an empty page where your products or articles are.',
    steps: [
      'Render each page template on the server, as you do for the homepage.',
      'Examine the search pages and the list pages first. A script usually builds them in the browser.',
      'Test a category page and a detail page with JavaScript off.',
    ],
  },

  // --- security ----------------------------------------------------------
  'https-transport': {
    problem:
      'The site uses HTTPS without HSTS, so an attacker can change the first request to HTTP',
    standards: ['RFC 6797', 'RFC 9110'],
    meaning:
      'Agents do not trust a site without HTTPS, and some agents refuse to make a purchase or send a form there. Without HSTS, an attacker can change the first request to HTTP before the redirect to HTTPS occurs.',
    steps: [
      'Use HTTPS for each page, and redirect HTTP permanently.',
      'Send Strict-Transport-Security with a max-age of one year or more.',
      'Add includeSubDomains when each subdomain has a certificate.',
    ],
    good: {
      label: 'The header that prevents a first request with HTTP',
      lang: 'http',
      code: 'Strict-Transport-Security: max-age=31536000; includeSubDomains',
    },
    docs: {
      label: 'RFC 6797, HTTP Strict Transport Security',
      url: 'https://www.rfc-editor.org/rfc/rfc6797',
    },
  },

  'security-headers': {
    problem: 'The basic security headers are missing, so an agent cannot rate the site as safe',
    standards: ['OWASP', 'CSP Level 3'],
    meaning:
      'Some agents spend money or send forms for a customer. More and more of them examine if a site is safe before they do this. When the basic security headers are missing, the agent rates your site lower.',
    steps: [
      'Send X-Content-Type-Options: nosniff.',
      'Set a frame policy with CSP frame-ancestors or with X-Frame-Options.',
      'Add a Referrer-Policy. Add a Content-Security-Policy when you know which resources your pages load.',
    ],
    good: {
      label: 'A basic set of headers',
      lang: 'http',
      code: `X-Content-Type-Options: nosniff
Referrer-Policy: strict-origin-when-cross-origin
Content-Security-Policy: frame-ancestors 'self'`,
    },
    docs: { label: 'OWASP secure headers', url: 'https://owasp.org/www-project-secure-headers/' },
  },
  // --- machine-readable content ------------------------------------------
  'llms-txt': {
    problem: 'The site has no llms.txt, so no file tells a model what you offer and where',
    standards: ['llms.txt'],
    meaning:
      'llms.txt is a short Markdown file for language models. It states what your site offers and where the important pages are. It is the one file that you write directly for a model, so it is the simplest way to control how an assistant describes you.',
    steps: [
      'Create /llms.txt with an H1 that names your organisation, and a summary of one line.',
      'List the important pages below headings. Write each page as a Markdown link with a short description.',
      'Keep the file below some hundreds of lines, and update it when the site changes.',
    ],
    good: {
      label: '/llms.txt',
      lang: 'markdown',
      code: `# Example Health

> Hospital group in Pennsylvania. Find a doctor, book care, pay a bill.

## Care
- [Find a doctor](https://example.com/find-a-doctor): search by specialty and location
- [Locations](https://example.com/locations): hospitals and clinics with hours

## Admin
- [Pay a bill](https://example.com/billing): online payment and billing questions`,
    },
    docs: { label: 'llms.txt proposal', url: 'https://llmstxt.org/' },
  },

  'json-ld': {
    problem: 'The page has no structured data, so an agent must derive your facts from the layout',
    standards: ['schema.org', 'JSON-LD 1.1'],
    meaning:
      'Structured data is the part of your page that a machine can read without interpretation. Without it, an agent derives a price from the layout. With it, the agent reads the price as a number with a currency.',
    steps: [
      'Add JSON-LD in a script element. Do not spread microdata through the markup.',
      'Describe the entity that is the subject of the page.',
      'Validate the block. A parser ignores a block with a syntax error completely.',
    ],
    good: {
      label: 'A product that an agent can read directly',
      lang: 'html',
      code: `<script type="application/ld+json">
{
  "@context": "https://schema.org",
  "@type": "Product",
  "name": "Blue Widget",
  "offers": {
    "@type": "Offer",
    "price": "24.00",
    "priceCurrency": "GBP",
    "availability": "https://schema.org/InStock"
  }
}
</script>`,
    },
    docs: { label: 'schema.org', url: 'https://schema.org/' },
  },

  'llms-quality': {
    problem: 'llms.txt is not a short list of links to the important pages',
    standards: ['llms.txt'],
    meaning:
      'llms.txt is useful because it is short. A model can read the full file and then knows which page to read next. A file that copies the content of the site does not help the model to find a page.',
    steps: [
      'Write the file as a list of contents, and not as a description of the company.',
      'Link to the full pages. Do not copy their content into the file.',
      'Remove each line that is marketing text and not a link to a page.',
    ],
  },

  'agents-md': {
    problem: 'The site has no AGENTS.md, so each agent uses its own default rules',
    standards: ['AGENTS.md'],
    meaning:
      'In AGENTS.md, you tell an agent what it can do on your site and what it must not do. You also state how many requests it can send, and how to contact you. Without the file, each agent follows its own default rules on your servers.',
    steps: [
      'Publish /AGENTS.md with the actions that you permit and the actions that you do not want.',
      'State the request rate that you accept, and a contact address.',
      'If you have an API or an MCP server, name it. Agents then use it and do not read the HTML pages.',
    ],
    good: {
      label: '/AGENTS.md',
      lang: 'markdown',
      code: `# Agent instructions

You may browse public pages and read pricing.
Please do not submit contact or booking forms on a person's behalf without confirmation.

## Rate
Up to 1 request per second.

## Better routes
- API: https://example.com/openapi.json
- Contact: agents@example.com`,
    },
  },

  'markdown-negotiation': {
    problem: 'An agent that asks for Markdown gets HTML with layout and scripts',
    standards: ['RFC 9110', 'CommonMark'],
    meaning:
      'An agent reads Markdown more reliably than HTML with layout and scripts. If you answer a request with Accept: text/markdown with a Markdown version of the page, the model gets your content with almost no other text.',
    steps: [
      'Send a Markdown version of the page when the request asks for text/markdown.',
      'Send Vary: Accept, so that a cache keeps the two versions apart.',
      'Send the same HTML as before to each other client.',
    ],
    good: {
      label: 'A correct answer to a request for Markdown',
      lang: 'http',
      code: `GET /products/widget
Accept: text/markdown

HTTP/1.1 200 OK
Content-Type: text/markdown; charset=utf-8
Vary: Accept`,
    },
    docs: {
      label: 'RFC 9110, content negotiation',
      url: 'https://www.rfc-editor.org/rfc/rfc9110#name-content-negotiation',
    },
  },

  'high-value-schema': {
    problem:
      'Your main entities have no markup, so an agent cannot read your products, articles or answers',
    standards: ['schema.org'],
    meaning:
      'WebSite and WebPage markup gives an agent almost no information. An assistant can do more with the types that describe your entities: products with offers, articles with authors, and questions with answers.',
    steps: [
      'Add markup for your main entity type. Use Product and Offer for a shop, Article and Author for a publisher, and FAQPage for support pages.',
      'Add BreadcrumbList, so that an agent knows where a page is in your site structure.',
      'Keep the markup equal to the content that the page shows.',
    ],
    good: {
      label: 'A question and its answer in a form that a machine can read',
      lang: 'html',
      code: `<script type="application/ld+json">
{
  "@context": "https://schema.org",
  "@type": "FAQPage",
  "mainEntity": [{
    "@type": "Question",
    "name": "Do you accept new patients?",
    "acceptedAnswer": { "@type": "Answer", "text": "Yes, at all locations." }
  }]
}
</script>`,
    },
  },

  'org-schema-completeness': {
    problem: 'The Organization data does not say who you are and how to contact you',
    standards: ['schema.org'],
    meaning:
      'A model uses the Organization node to answer the question "who are they, and how do I contact them". When the node has few fields, the assistant collects your data from other sources. Those sources can be old, or they can describe another organisation.',
    steps: [
      'Publish an Organization node with name, url and logo.',
      'Add contactPoint and address, so that an agent can contact you and not only describe you.',
      'Use sameAs to link to the profiles that are yours.',
    ],
    good: {
      label: 'Organization data that an agent can use',
      lang: 'html',
      code: `<script type="application/ld+json">
{
  "@context": "https://schema.org",
  "@type": "Organization",
  "name": "Example Health",
  "url": "https://example.com",
  "logo": "https://example.com/logo.png",
  "contactPoint": {
    "@type": "ContactPoint",
    "telephone": "+1-484-337-4000",
    "contactType": "customer service"
  },
  "sameAs": ["https://www.linkedin.com/company/example-health"]
}
</script>`,
    },
  },

  'trust-pages': {
    problem: 'The about, contact or privacy URL does not give a page with content of its own',
    standards: [],
    meaning:
      'A model requests the about, contact and privacy pages when it decides if you are a real organisation. A page with almost no text, or a page that has content only after JavaScript runs, counts as a missing page.',
    steps: [
      'Make sure that /about, /contact and /privacy each give a page with content of its own.',
      'Put a postal address and a way to contact you in the text. An image or a form alone is not sufficient.',
      'Link to these pages from the footer, so that a crawler can reach them.',
    ],
  },

  'content-freshness': {
    problem:
      'The page does not say when its content changed, so an agent cannot tell if it is current',
    standards: ['RFC 9110', 'Open Graph'],
    meaning:
      'An agent must decide if its copy of a page is current. Without a date of the last change, the agent has two options. It requests each page again, which uses your bandwidth. Or it trusts an old copy, which gives your customer wrong information.',
    steps: [
      'Send a Last-Modified header, and answer If-Modified-Since correctly.',
      'Add article:modified_time or og:updated_time to the content pages.',
      'Include dateModified in your JSON-LD.',
    ],
    good: {
      label: 'Three ways to give the date of the last change',
      lang: 'html',
      code: `Last-Modified: Tue, 12 Aug 2026 09:14:00 GMT

<meta property="article:modified_time" content="2026-08-12T09:14:00Z">
"dateModified": "2026-08-12"`,
    },
  },

  'context-budget': {
    problem: 'A page has more text than a model can read in one pass',
    standards: [],
    meaning:
      'A model reads a page in a context window of a fixed size. A page with inline scripts, the full navigation and tracking markup can fill that window before the content starts. The agent then reads your header and none of the content.',
    steps: [
      'Keep the HTML small. Move scripts and styles to external files.',
      'Do not put the full navigation as inline markup on each page.',
      'Put the content near the start of the document, before the navigation and the footer.',
    ],
  },
  // --- agent protocols & API ---------------------------------------------
  'openapi-spec': {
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
  },

  'openapi-quality': {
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
  },

  'oauth-discovery': {
    problem: 'An agent cannot find your authorization endpoints without help from a person',
    standards: ['RFC 8414', 'OpenID Connect'],
    meaning:
      'If a person must tell an agent where to authenticate, the agent cannot start without that person. With discovery metadata, a tool finds the endpoints. A developer does not have to read the documentation and write the endpoints into the code.',
    steps: [
      'Publish authorization server metadata (RFC 8414), or an OpenID configuration document.',
      'Publish it at the standard /.well-known path.',
      'Keep the endpoints in the document correct. A wrong endpoint causes more problems than a missing document.',
    ],
    good: {
      label: '/.well-known/oauth-authorization-server',
      lang: 'json',
      code: `{
  "issuer": "https://example.com",
  "authorization_endpoint": "https://example.com/oauth/authorize",
  "token_endpoint": "https://example.com/oauth/token",
  "scopes_supported": ["appointments:read", "appointments:write"]
}`,
    },
    docs: { label: 'RFC 8414', url: 'https://www.rfc-editor.org/rfc/rfc8414' },
  },

  'scoped-permissions': {
    problem:
      'You do not publish your OAuth scopes, so an agent must ask for all access or for none',
    standards: ['RFC 6749', 'OpenAPI 3.1'],
    meaning:
      'An agent that asks for access must know which scopes it can ask for. If you do not publish the scopes, the agent asks for all access, which your customer should refuse. Or it asks for no access, and then it cannot do its task.',
    steps: [
      'List your scopes in the security scheme of the OpenAPI document and in your discovery document.',
      'Name each scope for the access that it gives, in the form resource:action.',
      'Keep each scope small, so that a customer can grant it without a large risk.',
    ],
    good: {
      label: 'Scopes that a person can understand and grant',
      lang: 'json',
      code: `"scopes": {
  "appointments:read": "See existing appointments",
  "appointments:write": "Book and cancel appointments",
  "billing:read": "See outstanding balances"
}`,
    },
  },

  'mcp-discovery': {
    problem: 'The MCP server has no discovery document, so an agent cannot find your tools',
    standards: ['MCP'],
    meaning:
      'An agent does not use an MCP server that it cannot find. With a discovery document, an assistant can connect to your tools when the customer names your organisation. Without it, a person must write the URL of the server into a configuration file.',
    steps: [
      'Publish /.well-known/mcp.json with the URL of your server.',
      'Name the server in llms.txt and AGENTS.md too.',
      'Give each tool a name and a description that a new user can understand.',
    ],
    good: {
      label: '/.well-known/mcp.json',
      lang: 'json',
      code: `{
  "servers": [{
    "name": "example-health",
    "url": "https://mcp.example.com",
    "description": "Search doctors, check locations, request appointments."
  }]
}`,
    },
    docs: { label: 'Model Context Protocol', url: 'https://modelcontextprotocol.io/' },
  },

  'json-error-responses': {
    problem:
      'The API answers an error with HTML, so an agent cannot read the cause and tries again',
    standards: ['RFC 9457'],
    meaning:
      'When an API answers an error with an HTML page, the agent gets markup and no cause. It usually sends the same call again and gets the same page. The agent then uses its requests on calls that cannot succeed.',
    steps: [
      'Answer an error on an API route with JSON that has a code and a message for a person.',
      'Use the correct status code. Do not answer with status 200 and an error in the body.',
      'Use the problem details format of RFC 9457. Many clients can read it already.',
    ],
    good: {
      label: 'An error that an agent can use',
      lang: 'http',
      code: `HTTP/1.1 422 Unprocessable Content
Content-Type: application/problem+json

{
  "type": "https://example.com/errors/invalid-date",
  "title": "Invalid appointment date",
  "detail": "The date must be in the future.",
  "status": 422
}`,
    },
    docs: { label: 'RFC 9457, problem details', url: 'https://www.rfc-editor.org/rfc/rfc9457' },
  },

  'a2a-agent-card': {
    problem: 'The site has no A2A agent card, so no agent can give a task to your agent',
    standards: ['A2A'],
    meaning:
      'From an agent card, an agent learns what your agent can do and how to send it a request. The card has the same function for an agent as a page with your services has for a person. Without a card, no agent can give a task to your agent.',
    steps: [
      'Publish an Agent Card at /.well-known/agent-card.json.',
      'Describe the skills that you offer, with the form of the input and the output.',
      'Give the endpoint and the authentication that it needs.',
    ],
    good: {
      label: '/.well-known/agent-card.json',
      lang: 'json',
      code: `{
  "name": "Example Health Assistant",
  "description": "Finds doctors and requests appointments.",
  "url": "https://agent.example.com/a2a",
  "skills": [{
    "id": "find-doctor",
    "description": "Find a doctor by specialty and location"
  }]
}`,
    },
  },

  'agents-json': {
    problem: 'The site has no agents.json, so no file connects the goals of a customer to your API',
    standards: ['agents.json'],
    meaning:
      'agents.json connects each goal of a customer to the API calls that reach it. For example, it tells an agent which three endpoints to call, and in which sequence, for the request "book me an appointment".',
    steps: [
      'Publish /.well-known/agents.json.',
      'Describe each goal as a flow with a name over the API that you have.',
      'Keep it equal to the OpenAPI document that it refers to.',
    ],
  },

  // --- commerce ----------------------------------------------------------
  'cart-reachable': {
    problem:
      'The cart has no content without JavaScript, so a shopping agent cannot start a purchase',
    standards: [],
    meaning:
      'A shopping agent must read the cart before it can buy. If the cart has content only after JavaScript runs, each agent that does not run JavaScript stops before the purchase.',
    steps: [
      'Render the contents of the cart on the server: the items, the quantities and the totals.',
      'Keep the cart at a URL that does not change, such as /cart. Do not use a dialog that has no URL.',
      'Make sure that the totals are in the HTML, and that the browser does not calculate them.',
    ],
  },

  'commerce-protocol': {
    problem:
      'The shop has no checkout for machines, so a purchase by an agent fails when your pages change',
    standards: ['UCP', 'ACP'],
    meaning:
      'With an agent commerce protocol, a shopping agent completes a purchase through a defined interface. Without one, the agent must complete your checkout form. Each purchase by an agent then fails when you change that form.',
    steps: [
      'Publish a checkout interface for machines: UCP at /.well-known/ucp, or ACP at /.well-known/acp.json.',
      'Describe what a customer can buy and what a purchase needs.',
      'Keep the checkout for persons as it is.',
    ],
  },

  'pricing-discoverable': {
    problem: 'A machine cannot read your prices, so an assistant omits you from a comparison',
    standards: ['schema.org'],
    meaning:
      'The price is the fact about a product that customers ask for most. An assistant that compares products needs the price as a number. The price can be only in the layout of a marketing page, or behind a form for a quote. The assistant then omits you from the comparison.',
    steps: [
      'Publish prices at a URL that does not change, or as schema.org Offer data on the product page.',
      'Include the currency and the availability, and not only the number.',
      'Keep the price in the markup equal to the price that the page shows.',
    ],
    good: {
      label: 'A price with a currency',
      lang: 'html',
      code: `<script type="application/ld+json">
{
  "@context": "https://schema.org",
  "@type": "Offer",
  "price": "24.00",
  "priceCurrency": "GBP",
  "availability": "https://schema.org/InStock"
}
</script>`,
    },
  },
};
