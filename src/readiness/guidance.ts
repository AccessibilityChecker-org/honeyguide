/**
 * Fix guidance for the readiness checks: what is wrong, why an agent cares, and
 * what to do about it.
 *
 * `remediation` on each check is one sentence, which is enough to score a site
 * and nowhere near enough to fix one. This catalog carries the longer form:
 *
 *   problem   one sentence naming what is wrong, for a work list heading
 *   meaning   why an agent cares, in plain language
 *   steps     the ordered fix
 *   good/bad  copyable samples, so somebody recognises their own markup
 *   docs      the spec, for whoever wants the source
 *   standards published specs the check measures against
 *   wcag      the accessibility criterion, on the few checks that restate one
 *
 * Kept separate from the check definitions so the check files stay readable as
 * logic. Exported on its own (`honeyguide/guidance`) so a consumer can build a
 * reference table without running a scan.
 *
 * A test asserts that every check id has an entry here and that no entry is
 * orphaned, so this catalog and the check registry cannot drift apart.
 */

import type { GuidanceEntry } from './types.js';

export const GUIDANCE: Readonly<Record<string, GuidanceEntry>> = {
  // --- discovery ---------------------------------------------------------
  'http-accessibility': {
    problem: 'Your homepage does not answer a plain HTTP request cleanly',
    standards: ['RFC 9110'],
    meaning:
      'Every agent starts by fetching your homepage over plain HTTP before it does anything clever. If that first request fails, times out, or answers with an error, there is no second attempt: the agent reports that your site is unreachable and moves on.',
    steps: [
      'Make sure the bare domain answers a GET request with a 200 or a clean redirect to your canonical host.',
      'Check the response from outside your network and outside your CDN cache.',
      'Keep time-to-first-byte under a couple of seconds; several agents abandon slower origins.',
    ],
    good: {
      label: 'A healthy first response',
      lang: 'http',
      code: `GET / HTTP/1.1
Host: example.com

HTTP/1.1 200 OK
Content-Type: text/html; charset=utf-8`,
    },
  },

  'agent-ua-reachability': {
    problem: 'Requests from AI agents are being blocked or challenged',
    standards: ['robots.txt', 'RFC 9309'],
    meaning:
      'Bot protection that blocks anything without a browser-shaped user agent also blocks the assistants your customers use. The page loads perfectly for you and returns a challenge page to them, so the failure is invisible from the inside.',
    steps: [
      'Allow the published assistant agents through your WAF: ChatGPT-User, Claude-User, Perplexity-User and the rest.',
      'Rate-limit them rather than blocking them outright if traffic is a concern.',
      'Test with curl and an agent user agent from an address outside your network.',
    ],
    good: {
      label: 'Verify it yourself',
      lang: 'bash',
      code: 'curl -sI -A "Mozilla/5.0 (compatible; Claude-User/1.0)" https://example.com | head -1',
    },
  },

  'ai-crawler-access': {
    problem: 'robots.txt tells AI crawlers to stay out',
    partialProblem: 'There is no robots.txt, so your crawler policy is undeclared',
    standards: ['robots.txt', 'RFC 9309'],
    meaning:
      'robots.txt is the first file an agent reads. A blanket disallow, or a rule naming the AI crawlers specifically, removes you from the answers assistants give, including answers about your own products.',
    steps: [
      'Decide deliberately which crawlers you want. Blocking them is a valid choice; blocking them by accident is not.',
      'Remove agent-specific Disallow rules you did not intend.',
      'Keep the sitemap line: it is how a crawler finds the rest of the site.',
    ],
    good: {
      label: 'robots.txt that lets assistants in',
      lang: 'text',
      code: `User-agent: *
Allow: /

Sitemap: https://example.com/sitemap.xml`,
    },
    bad: {
      label: 'Blocked without meaning to',
      lang: 'text',
      code: `User-agent: ChatGPT-User
Disallow: /

User-agent: Claude-User
Disallow: /`,
    },
    docs: { label: 'robots.txt specification', url: 'https://www.rfc-editor.org/rfc/rfc9309.html' },
  },

  sitemap: {
    problem: 'No XML sitemap, so agents can only find what they stumble across',
    standards: ['sitemaps.org', 'robots.txt'],
    meaning:
      'A sitemap is how an agent learns what pages exist without guessing from links. Without one it sees only what it can reach by crawling, which on a JavaScript-heavy site can be the homepage and nothing else.',
    steps: [
      'Publish an XML sitemap and reference it from robots.txt.',
      'Include lastmod dates. They are what tells an agent whether to re-read a page.',
      'Split into a sitemap index once you pass 50,000 URLs.',
    ],
    good: {
      label: 'A sitemap entry with a freshness signal',
      lang: 'xml',
      code: `<url>
  <loc>https://example.com/products/widget</loc>
  <lastmod>2026-08-14</lastmod>
</url>`,
    },
    docs: { label: 'sitemaps.org protocol', url: 'https://www.sitemaps.org/protocol.html' },
  },

  'agent-friendly-404': {
    problem: 'Missing pages answer 200, so agents read an error page as your content',
    standards: ['RFC 9110'],
    meaning:
      'A missing page that answers 200 with "not found" text is worse than a 404. The agent believes it succeeded, reads the empty page as your real content, and reports whatever it found there as fact.',
    steps: [
      'Return a real 404 status for pages that do not exist, not a 200 with an error page.',
      'Return 410 for pages you have deliberately removed.',
      'Keep the body useful. A search box and some links beat a bare error.',
    ],
    good: {
      label: 'An honest miss',
      lang: 'http',
      code: `HTTP/1.1 404 Not Found
Content-Type: text/html; charset=utf-8`,
    },
    bad: {
      label: 'A soft 404, which lies to the agent',
      lang: 'http',
      code: `HTTP/1.1 200 OK

<h1>Sorry, we couldn't find that page</h1>`,
    },
  },

  'meta-robots-indexable': {
    problem: 'A noindex rule is keeping your homepage out of every index',
    standards: ['robots meta', 'RFC 9309'],
    meaning:
      'A noindex on your homepage tells every crawler, including the ones that build the indexes AI assistants answer from, to leave you out. It is usually left over from a staging environment and nobody notices for months.',
    steps: [
      'Remove any robots meta tag that contains noindex or nofollow from pages you want found.',
      'Check the X-Robots-Tag response header too. It does the same thing invisibly.',
      'Keep noindex for genuinely private pages, and nowhere else.',
    ],
    good: {
      label: 'Indexable',
      lang: 'html',
      code: '<meta name="robots" content="index, follow">',
    },
    bad: {
      label: 'Invisible to every assistant',
      lang: 'html',
      code: '<meta name="robots" content="noindex, nofollow">',
    },
  },

  'redirect-hygiene': {
    problem: 'Redirect chains and stub pages waste an agent’s step budget',
    standards: ['RFC 9110'],
    meaning:
      'Long redirect chains and stub pages that bounce agents around cost steps, and agents work to a step budget. Every hop is a request that could have been spent reading your content.',
    steps: [
      'Redirect straight to the final URL rather than through intermediates.',
      'Use 301 for permanent moves so the new address is remembered.',
      'Remove pages whose only content is a meta refresh or a JavaScript redirect.',
    ],
    good: {
      label: 'One hop, permanent',
      lang: 'http',
      code: `HTTP/1.1 301 Moved Permanently
Location: https://example.com/products/widget`,
    },
    bad: {
      label: 'A client-side bounce an agent may not follow',
      lang: 'html',
      code: '<meta http-equiv="refresh" content="0; url=/products/widget">',
    },
  },
  // --- content -----------------------------------------------------------
  'server-rendered-content': {
    problem: 'The page is empty until JavaScript runs, and many agents never run it',
    partialProblem: 'There is very little text on the page for an agent to work with',
    standards: [],
    meaning:
      'Many agents read the HTML your server sends and never run your JavaScript. If the page is an empty shell until the bundle executes, those agents see an empty page and conclude you have nothing to offer. A page that is served whole but nearly empty reads the same way to them: there is simply nothing to work with.',
    steps: [
      'Put the content that matters in the HTML the server sends: headings, prices, product names, body copy.',
      'If it currently arrives after the bundle runs, server-render or pre-render it, and hydrate on top of real HTML rather than replacing it.',
      'Check with JavaScript disabled, or with curl, and read what is actually there.',
    ],
    good: {
      label: 'Content in the HTML the server sends',
      lang: 'html',
      code: `<main>
  <h1>Blue Widget</h1>
  <p class="price">£24.00</p>
</main>`,
    },
    bad: {
      label: 'Nothing until the bundle runs',
      lang: 'html',
      code: `<div id="root"></div>
<script src="/app.js"></script>`,
    },
  },

  'document-metadata': {
    problem: 'Title, description or canonical URL are missing or duplicated',
    standards: ['HTML', 'WCAG 2.4.2'],
    meaning:
      'Title, description and canonical URL are how an agent decides what a page is and whether it is the authoritative copy. Missing or duplicated ones make your pages interchangeable, and an agent choosing between them may not choose yours.',
    steps: [
      'Give every page a unique, specific title element.',
      'Write a meta description that describes that page, not the company.',
      'Set a canonical link so duplicates collapse onto the page you want cited.',
    ],
    good: {
      label: 'Enough to identify the page',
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
      why: 'The title is the first thing that tells either what page this is.',
    },
  },

  'heading-hierarchy': {
    problem: 'The heading outline is broken, so agents cannot tell what the page contains',
    standards: ['HTML', 'WCAG 1.3.1'],
    meaning:
      'Headings are the outline an agent uses to work out what a page contains and which part answers the question it was sent with. A page with no H1, or one that jumps from H1 to H4, gives it no structure to navigate.',
    steps: [
      'One H1 per page, naming what the page is about.',
      'Nest levels without skipping: H2 under H1, H3 under H2.',
      'Use headings for structure and CSS for size, never the other way round.',
    ],
    good: {
      label: 'A readable outline',
      lang: 'html',
      code: `<h1>Find a doctor</h1>
  <h2>Primary care</h2>
    <h3>Accepting new patients</h3>`,
    },
    bad: {
      label: 'Styling masquerading as structure',
      lang: 'html',
      code: `<div class="page-title">Find a doctor</div>
<h4>Primary care</h4>`,
    },
    wcag: {
      criterion: '1.3.1',
      name: 'Info and Relationships',
      level: 'A',
      axeRules: ['heading-order', 'page-has-heading-one', 'empty-heading'],
      why: 'Headings are how both a screen reader and an agent work out what a page contains.',
    },
  },

  'semantic-landmarks': {
    problem: 'No landmarks, so agents cannot tell your content from your navigation',
    standards: ['HTML', 'ARIA', 'WCAG 1.3.1'],
    meaning:
      'Landmarks tell an agent which part of the page is the content and which is navigation, header and footer boilerplate. Without them it has to guess, and it often reads your menu instead of your page.',
    steps: [
      'Wrap the page content in a main element, once per page.',
      'Use header, nav and footer for the furniture around it.',
      'Give repeated landmarks distinct accessible names.',
    ],
    good: {
      label: 'The page says which part is the point',
      lang: 'html',
      code: `<header>…</header>
<nav aria-label="Primary">…</nav>
<main>
  <h1>Find a doctor</h1>
</main>
<footer>…</footer>`,
    },
    bad: {
      label: 'Divs all the way down',
      lang: 'html',
      code: `<div class="header">…</div>
<div class="content">…</div>`,
    },
    wcag: {
      criterion: '1.3.1',
      name: 'Info and Relationships',
      level: 'A',
      axeRules: ['region', 'landmark-one-main', 'landmark-unique'],
      why: 'Landmarks are the map of the page. Without them both have to guess where things are.',
    },
  },

  'link-text-quality': {
    problem: 'Links do not say where they go, so agents cannot choose between them',
    standards: ['WCAG 2.4.4'],
    meaning:
      'An agent decides where to click from the link text alone; it has no surrounding page to glance at. "Click here" and "Read more" tell it nothing, so it either guesses or gives up on that path.',
    steps: [
      'Write link text that describes the destination on its own.',
      'Avoid bare URLs and "here" as the whole of a link.',
      'Where design demands a short label, add an aria-label carrying the full meaning.',
    ],
    good: {
      label: 'Says where it goes',
      lang: 'html',
      code: '<a href="/doctors/primary-care">Browse primary care doctors</a>',
    },
    bad: {
      label: 'Meaningless out of context',
      lang: 'html',
      code: '<a href="/doctors/primary-care">Click here</a>',
    },
    wcag: {
      criterion: '2.4.4',
      name: 'Link Purpose (In Context)',
      level: 'A',
      axeRules: ['link-name', 'link-in-text-block'],
      why: '"Click here" tells a screen reader user and an agent equally little about where it goes.',
    },
  },

  'img-alt-coverage': {
    problem: 'Images carry no alternative text, so their information is lost',
    standards: ['HTML', 'WCAG 1.1.1'],
    meaning:
      'An image with no alternative text carries nothing to anything that cannot see. When the image is a product photo, a chart or a button, whatever it was communicating is simply missing from what the agent reads.',
    steps: [
      'Describe what the image conveys, not what it depicts.',
      'Use alt="" for purely decorative images so they are skipped deliberately.',
      'Never leave alt off entirely. That is the case that gets guessed at.',
    ],
    good: {
      label: 'Informative and decorative, each handled',
      lang: 'html',
      code: `<img src="/widget.jpg" alt="Blue widget, 40mm, shown from the front">
<img src="/divider.svg" alt="">`,
    },
    bad: {
      label: 'A filename is not a description',
      lang: 'html',
      code: '<img src="/IMG_2841.jpg">',
    },
    wcag: {
      criterion: '1.1.1',
      name: 'Non-text Content',
      level: 'A',
      axeRules: ['image-alt', 'input-image-alt', 'area-alt'],
      why: 'An image with no alternative text carries no information to anything that cannot see it.',
    },
  },

  'interior-pages-render': {
    problem: 'Interior pages are empty without JavaScript, even though the homepage is not',
    standards: [],
    meaning:
      'A homepage that server-renders while the pages behind it do not is the commonest version of this problem. The agent gets in, then hits a wall exactly where your products or articles live.',
    steps: [
      'Apply the same rendering strategy to templates as to the homepage.',
      'Watch for search and listing pages in particular. They are usually client-side.',
      'Test a category page and a detail page with JavaScript off.',
    ],
  },

  // --- security ----------------------------------------------------------
  'https-transport': {
    problem: 'HTTPS is served without HSTS, so the first request can still be downgraded',
    standards: ['RFC 6797', 'RFC 9110'],
    meaning:
      'Agents treat plaintext origins as untrustworthy and several refuse to transact with them at all. HSTS is what stops the first request being downgraded before the redirect happens.',
    steps: [
      'Serve everything over HTTPS and redirect HTTP permanently.',
      'Send Strict-Transport-Security with a long max-age.',
      'Add includeSubDomains once you are confident every subdomain has a certificate.',
    ],
    good: {
      label: 'The header that closes the gap',
      lang: 'http',
      code: 'Strict-Transport-Security: max-age=31536000; includeSubDomains',
    },
    docs: {
      label: 'RFC 6797, HTTP Strict Transport Security',
      url: 'https://www.rfc-editor.org/rfc/rfc6797',
    },
  },

  'security-headers': {
    problem: 'Baseline security headers are missing, so agents cannot judge the origin as safe',
    standards: ['OWASP', 'CSP Level 3'],
    meaning:
      "Agents that act on a customer's behalf, spending money or submitting forms, increasingly weigh whether an origin looks safe to transact with. Missing baseline headers is a cheap signal that counts against you.",
    steps: [
      'Send X-Content-Type-Options: nosniff.',
      'Set a frame policy, via CSP frame-ancestors or X-Frame-Options.',
      'Add a Referrer-Policy, and a Content-Security-Policy once you know what your pages load.',
    ],
    good: {
      label: 'A baseline set',
      lang: 'http',
      code: `X-Content-Type-Options: nosniff
Referrer-Policy: strict-origin-when-cross-origin
Content-Security-Policy: frame-ancestors 'self'`,
    },
    docs: { label: 'OWASP secure headers', url: 'https://owasp.org/www-project-secure-headers/' },
  },
  // --- machine-readable content ------------------------------------------
  'llms-txt': {
    problem: 'No llms.txt, so nothing tells a model what you offer or where to look',
    standards: ['llms.txt'],
    meaning:
      'llms.txt is a short Markdown map of your site written for language models: what you offer and where the good pages are. It is the cheapest way to control how an assistant describes you, because it is the one file you write for that audience directly.',
    steps: [
      'Create /llms.txt with an H1 naming your organisation and a one-line summary.',
      'List the pages that matter under headings, each as a Markdown link with a short gloss.',
      'Keep it under a few hundred lines and update it when the site changes.',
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
    problem: 'No structured data, so agents have to infer your facts from the layout',
    standards: ['schema.org', 'JSON-LD 1.1'],
    meaning:
      'Structured data is the one part of your page a machine does not have to interpret. It is the difference between an agent inferring a price from the layout and reading it as a number with a currency attached.',
    steps: [
      'Add JSON-LD in a script tag rather than microdata scattered through the markup.',
      'Describe the entity the page is actually about.',
      'Validate it. A malformed block is ignored entirely rather than partly used.',
    ],
    good: {
      label: 'A product an agent can read without guessing',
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
    problem: 'llms.txt has grown into a second homepage instead of a table of contents',
    standards: ['llms.txt'],
    meaning:
      'An llms.txt that has become a second homepage stops being useful. Its value is that it is short: a model can read the whole thing and know where to go next.',
    steps: [
      'Treat it as a table of contents, not a brochure.',
      'Link out to full pages instead of pasting their content in.',
      'Cut anything that is marketing rather than navigation.',
    ],
  },

  'agents-md': {
    problem: 'No AGENTS.md, so every agent applies its own defaults to your site',
    standards: ['AGENTS.md'],
    meaning:
      'AGENTS.md is where you tell an agent how to behave on your site: what it may do, what it should not, how fast it may go, and who to contact. Without one, every agent applies its own defaults to your infrastructure.',
    steps: [
      'Publish /AGENTS.md describing permitted actions and any you want avoided.',
      'State rate expectations and a contact address.',
      'Point at your API or MCP server if you have one, so agents use it instead of scraping.',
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
    problem: 'Agents asking for Markdown get HTML wrapped in layout and script',
    standards: ['RFC 9110', 'CommonMark'],
    meaning:
      'Given the choice, an agent reads Markdown far more reliably than HTML wrapped in layout and script. Answering Accept: text/markdown with a clean rendition removes most of the noise between your content and the model reading it.',
    steps: [
      'Serve a Markdown rendition when the request asks for text/markdown.',
      'Send Vary: Accept so caches keep the two apart.',
      'Fall back to HTML unchanged for everyone else.',
    ],
    good: {
      label: 'Content negotiation done properly',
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
    problem: 'Your core entities are unmarked, so agents cannot read products, articles or answers',
    standards: ['schema.org'],
    meaning:
      'Generic WebSite and WebPage markup says almost nothing. The types that change what an assistant can do are the ones describing your actual entities: products with offers, articles with authors, questions with answers.',
    steps: [
      'Mark up your core entity type: Product and Offer for a shop, Article and Author for publishing, FAQPage for support.',
      'Add BreadcrumbList so an agent can place a page in your hierarchy.',
      'Keep the markup in step with what the page shows.',
    ],
    good: {
      label: 'A question and its answer, machine-readable',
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
    problem: 'The Organization data is too thin to say who you are or how to reach you',
    standards: ['schema.org'],
    meaning:
      'The Organization node is how a model answers "who are they, and how do I reach them". A thin one leaves the assistant assembling your identity from whatever it can find elsewhere, which may be out of date or somebody else entirely.',
    steps: [
      'Publish an Organization node with name, url and logo.',
      'Add contactPoint and address so an agent can act, not just describe.',
      'Use sameAs to link the profiles that are genuinely yours.',
    ],
    good: {
      label: 'Identity an agent can rely on',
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
    problem: 'About, contact or privacy do not resolve to real pages with substance',
    standards: [],
    meaning:
      'About, contact and privacy are the URLs a model checks when it is deciding whether you are a real organisation. Stubs, or pages that only exist behind JavaScript, read as an absence rather than a page.',
    steps: [
      'Make /about, /contact and /privacy resolve to real pages with substance.',
      'Put a postal address and a contact route in text, not only in an image or a form.',
      'Link them from the footer so they are reachable by crawling.',
    ],
  },

  'content-freshness': {
    problem: 'Nothing says when your content changed, so agents cannot tell stale from current',
    standards: ['RFC 9110', 'Open Graph'],
    meaning:
      'An agent has to decide whether the copy it holds is still current. With no freshness signal it either re-fetches everything, which wastes your bandwidth, or trusts a stale copy, which misinforms your customer.',
    steps: [
      'Send a Last-Modified header, and honour If-Modified-Since.',
      'Add article:modified_time or og:updated_time to content pages.',
      'Include dateModified in your JSON-LD.',
    ],
    good: {
      label: 'Three ways to say when this changed',
      lang: 'html',
      code: `Last-Modified: Tue, 12 Aug 2026 09:14:00 GMT

<meta property="article:modified_time" content="2026-08-12T09:14:00Z">
"dateModified": "2026-08-12"`,
    },
  },

  'context-budget': {
    problem: 'Pages are too heavy to read in one pass, so agents run out of context first',
    standards: [],
    meaning:
      'A model reads a page inside a fixed context window. A page bloated with inlined scripts, repeated navigation and tracking markup can exhaust that budget before the content arrives, so the agent reads your header and nothing else.',
    steps: [
      'Keep the served HTML lean; move scripts and styles to external files.',
      'Avoid repeating the entire navigation as inline markup on every page.',
      'Put the content early in the document rather than after the furniture.',
    ],
  },
  // --- agent protocols & API ---------------------------------------------
  'openapi-spec': {
    problem:
      'You have an API with no machine-readable description, so agents drive the website instead',
    standards: ['OpenAPI 3.1'],
    meaning:
      'You have an API, and no machine-readable description of it. An agent that could have called one endpoint instead drives your website with a browser: slower for the customer, heavier for you, and far more likely to go wrong.',
    steps: [
      'Publish an OpenAPI document at /openapi.json or /.well-known/openapi.json.',
      'Or name it in a Link header on the homepage: Link: </api/spec.json>; rel="service-desc".',
      'Describe the operations an outside caller should use, not your whole internal surface.',
      'Link to it from llms.txt and AGENTS.md so it is discoverable.',
    ],
    good: {
      label: 'An operation an agent can call',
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
    problem: 'The API spec reads poorly as a tool definition, so agents will not call it',
    standards: ['OpenAPI 3.1'],
    meaning:
      'A spec becomes a tool definition when an agent reads it. Operations without an operationId or a real description arrive at the model as unlabelled buttons, and it will not press one it cannot name.',
    steps: [
      'Give every operation a stable operationId.',
      'Write summaries that say what the call does and when to use it.',
      'Describe parameters and give examples; an example is worth more than a type.',
    ],
    bad: {
      label: 'Technically valid, useless as a tool',
      lang: 'json',
      code: '{\n  "/doctors": { "get": { "responses": { "200": { "description": "OK" } } } }\n}',
    },
  },

  'oauth-discovery': {
    problem: 'Auth endpoints are not discoverable, so an agent cannot start on its own',
    standards: ['RFC 8414', 'OpenID Connect'],
    meaning:
      'If an agent has to be told out of band where to authenticate, it cannot start on its own. Discovery metadata is what turns "read the docs and hardcode the endpoints" into something a tool can do unattended.',
    steps: [
      'Publish RFC 8414 authorization server metadata, or an OpenID configuration document.',
      'Serve it from the standard /.well-known path.',
      'Keep the endpoints in it accurate. A wrong one is worse than none.',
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
    problem: 'Your scopes are undocumented, so an agent must ask for everything or nothing',
    standards: ['RFC 6749', 'OpenAPI 3.1'],
    meaning:
      'An agent asking for access needs to know what it can ask for. Undocumented scopes mean it either requests everything, which your customer should refuse, or nothing, which makes it useless.',
    steps: [
      'List your scopes in the OpenAPI security scheme and in your discovery document.',
      'Name them for what they allow, in the resource:action shape people expect.',
      'Keep them narrow enough that granting one is a small decision.',
    ],
    good: {
      label: 'Scopes a person can consent to sensibly',
      lang: 'json',
      code: `"scopes": {
  "appointments:read": "See existing appointments",
  "appointments:write": "Book and cancel appointments",
  "billing:read": "See outstanding balances"
}`,
    },
  },

  'mcp-discovery': {
    problem: 'The MCP server has no discovery path, so nothing can find your tools',
    standards: ['MCP'],
    meaning:
      'An MCP server nobody can find gets no traffic. Discovery is what lets an assistant connect to your tools because the customer mentioned your name, rather than because someone pasted a URL into a config file.',
    steps: [
      'Publish /.well-known/mcp.json pointing at your server.',
      'Reference it from llms.txt and AGENTS.md as well.',
      'Name and describe each tool the way you would to a new colleague.',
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
    problem: 'API errors answer with HTML, so agents retry into the same wall',
    standards: ['RFC 9457'],
    meaning:
      'When an API answers an error with an HTML page, the agent gets a wall of markup where it expected a reason. It usually retries the same call, hits the same page, and burns its budget on a loop.',
    steps: [
      'Return JSON for error responses on API routes, with a code and a human message.',
      'Use the right status code; do not return 200 with an error body.',
      'Consider RFC 9457 problem details for a shape that is already understood.',
    ],
    good: {
      label: 'An error an agent can act on',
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
    problem: 'No A2A agent card, so no agent can delegate work to yours',
    standards: ['A2A'],
    meaning:
      'An agent card is how another agent learns what yours can do and how to talk to it. It is the machine equivalent of a services page, and the absence of one means no agent can delegate anything to you.',
    steps: [
      'Publish an Agent Card at /.well-known/agent-card.json.',
      'Describe the skills you actually offer, with input and output shapes.',
      'Give the endpoint and the authentication it expects.',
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
    problem: 'No agents.json, so nothing maps customer intents onto your API',
    standards: ['agents.json'],
    meaning:
      'agents.json maps the things a customer wants to do onto the API calls that do them. It is the layer between "book me an appointment" and three endpoints in the right order.',
    steps: [
      'Publish /.well-known/agents.json.',
      'Describe each intent as a named flow over your existing API.',
      'Keep it in step with the OpenAPI document it refers to.',
    ],
  },

  // --- commerce ----------------------------------------------------------
  'cart-reachable': {
    problem: 'The cart does not render without JavaScript, so shopping agents stop at purchase',
    standards: [],
    meaning:
      'The cart is the one page a shopping agent must be able to read before it can do anything useful. If it only exists after JavaScript runs, every agent that does not run JavaScript stops at the moment of purchase.',
    steps: [
      'Server-render the cart contents: line items, quantities and totals.',
      'Keep /cart at a stable URL rather than a modal with no address.',
      'Make sure the totals are in the HTML, not computed in the browser.',
    ],
  },

  'commerce-protocol': {
    problem: 'No machine checkout path, so agent purchases depend on your UI never changing',
    standards: ['UCP', 'ACP'],
    meaning:
      'Agent commerce protocols let a shopping agent complete a purchase through a defined machine path rather than by driving your checkout form. Without one, every agent-assisted purchase depends on your UI never changing.',
    steps: [
      'Expose a machine checkout path: UCP at /.well-known/ucp, or ACP at /.well-known/acp.json.',
      'Describe what can be bought and what a purchase requires.',
      'Keep human checkout working unchanged alongside it.',
    ],
  },

  'pricing-discoverable': {
    problem: 'Prices are locked inside marketing pages, so you are left out of comparisons',
    standards: ['schema.org'],
    meaning:
      'Price is the single most requested fact about a product, and an assistant comparing options needs it as a number. Locked inside a marketing layout, or behind a "request a quote" form, you are left out of the comparison entirely.',
    steps: [
      'Publish prices at a stable URL, or express them as schema.org Offer data on the product page.',
      'Include the currency and the availability, not just the figure.',
      'Keep the marked-up price identical to the one on screen.',
    ],
    good: {
      label: 'A price with a currency attached',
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
