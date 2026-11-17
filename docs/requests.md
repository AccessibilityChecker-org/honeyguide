# What the scanner sends to your site

This document lists each request of a scan, the limits of a scan, and the flags that
change them. [SECURITY.md](../SECURITY.md) lists what the scanner refuses to do.

## A default scan

A default scan sends about 47 GET requests, and one more for each redirect hop. At most 6
requests are in flight at one time. The scanner tries a request again one time after a
network error, a timeout, or HTTP 502, 503 or 504. After HTTP 429, it tries again one time
when the wait is 5 seconds or less. The requests are:

- The homepage, one content-negotiation variant, and five fetches with the user-agent
  strings of real AI agents. Each of those five reads only enough to recognise a
  challenge page. `--no-ua-probes` turns them off. The five agents are ChatGPT-User,
  Claude-User, Perplexity-User, Google-Agent and meta-externalfetcher. The strings of the
  last two are from the pages of their providers:
  - [Google-Agent](https://developers.google.com/crawling/docs/crawlers-fetchers/google-agent).
    Google writes the Chrome version as `W.X.Y.Z`, and the probe sends `137.0.0.0`.
  - [meta-externalfetcher](https://developers.facebook.com/docs/sharing/webmasters/web-crawlers/):
    `meta-externalfetcher/1.1`.
- robots.txt.
- The sitemap: the first 3 that robots.txt declares, or `/sitemap.xml`. Below an index,
  up to 3 files on 2 levels, and 3 of the listed URLs on the site.
- One path that does not exist, to find a soft 404.
- Up to 4 interior pages.
- The about, contact and privacy pages. The scanner tries these places in order, and
  goes to the next only when the one before gives no page with content: the page that
  the homepage links to; `/about`, `/contact` and `/privacy`; their `-us` and `-policy`
  variants; the same paths under the homepage locale, such as `/en-US/about`. A linked
  page that is also in the interior sample is fetched one time.
- `/pricing` and `/cart`.
- 22 well-known documents (llms.txt, AGENTS.md, OpenAPI, MCP, OAuth, UCP and others).
- Up to 3 API descriptions that the homepage names in a `Link` header with
  `rel="service-desc"` or `rel="describedby"`.
- Up to 3 links on the same origin that llms.txt names.
- One `/api/` path that does not exist, when the site has an API surface.

The scanner reads at most 256 KiB of a failed response, because no check grades the
content of a 404 page. The homepage request goes first and alone. After it, the scanner
sends the other requests, 6 at a time. Some requests wait for an earlier answer: the
sitemap waits for robots.txt. The candidate paths of one trust page, and the child sitemaps
of a sitemap index, go one after another.

## When the homepage redirects

The homepage can redirect to `www`, to HTTPS, to a locale path or to a country domain.
The scan then reads the site where the homepage landed. The requests after the homepage
go to that host, with these exceptions:

- The AI user-agent probes start at the URL that you gave.
- A `Link` header of the homepage can name an API description on another origin.
- The interior pages and the sitemap samples can also be on the host that you typed.

Under `--probe`, the MCP session follows a redirect only to `www.` or to HTTPS. The
session goes to another site only when you name that host (`probeEndpointHosts`), or when
you pass `--probe-cross-origin`. The report names the landing place as
`finalUrl`, and the CLI prints it under the site. A redirect can depend on the location
of the scanner: when two scans of one site differ, compare `finalUrl` first.

Two results differ after a redirect to another site. A consent or login page gives no
report: when the final URL has a URL of your site as the parameter of the place to
return to, the
scan stops with `TARGET_BLOCKED` and sends no more requests. When the final host has no
`/about`, `/contact` or `/privacy` page with content, the scan asks the host in
your URL for it (at most 7 more requests). A page counts when it stays on your host and
is not the page that your host gives for a missing path.

## The `--dom` flag

`--dom` adds one GET for the home page and one GET for each style sheet that the page
names, plus one for each redirect hop. On 56 measured pages the sheets are 3 requests for
the median page, 19 or fewer for 9 pages of 10, and 93 for the largest. The limits are
100 sheets, 4 MiB for one sheet, 8 MiB for all sheets of a page, and 124 requests. A
sheet is often on another site than the page (4 of 10 measured sheets are). The scan
sends such a request to at most 4 other origins, follows a redirect only to an origin
that the page names, and applies the address policy to each request. The output lists
each host that got a request (`dom.hosts`) and the request count (`dom.requests`). Use
`--no-style-sheets` to fetch the home page only.

jsdom reads the page in a child process with a heap of 1,536 MB. The largest of the 56
measured pages needs 448 MB. When a page needs more, or when the `--deadline` ends first,
the child process ends and the command prints the audit result. The `dom` result then has
an `error` and `dom.stopped` is `memory` or `deadline`. The exit code is then 22, also
when the `--fail-on` gate fails. A `--max-old-space-size` value, on the command line of
Node or in `NODE_OPTIONS`, does not change the limit of the child process.

## Many pages of one site

Almost all requests of a scan are about the _origin_, not the page. Fetch the origin one
time and use it again:

```js
import { scanOrigin, scanPage } from 'honeyguide/readiness';

const origin = await scanOrigin('https://store.example'); // the ~47 requests, once
for (const url of pages) {
  const report = await scanPage(url, origin); // one request per page
}
```

`checkReadiness(site)` is `scanOrigin`, then `scanPage` on the homepage, and nothing
more. A page report has `page` next to `site`. Its page-level checks (metadata, headings,
landmarks, images, structured data, text from the server) read that page, and its
origin-level checks come from the origin scan. Keep an origin scan for the time that you
would trust a cached robots.txt.

## POST requests

The scanner sends no POST request unless you pass `--probe`. With that flag, the scanner
sends these requests:

- `initialize` to up to 5 candidate endpoints, until one answers.
- A GET for the older SSE transport, when an endpoint does not answer `initialize`.
- `notifications/initialized`, `tools/list` and `resources/list` in the session.
- A POST of `tools/list` to `/api/mcp`.

To grade the error contract, the scanner must call a tool that does not exist, so that
needs a second flag: `--probe-error-contract`. Under `--probe`, the scanner does not send
a request to an MCP endpoint on _another_ origin that the documents of your site name.
The exceptions are a host that you name (`probeEndpointHosts`) and the flag
`--probe-cross-origin`.

## Limits

A scan has limits: a deadline of 60 seconds, a budget of 250 requests and a budget of
32 MiB for all responses. You can change each of them. Each response also has a size
limit, and each origin has a circuit breaker.

A check that the scanner could not run is `na` with `unmeasured: true`, and its evidence
string gives the reason. It is never a `fail`, because a deadline that ended is a fact
about the scan and not a finding about the site. Its weight stays in the denominator, so
the score of a partial scan is a lower bound: it is never higher than the score of a
complete scan of the same site. When a scan measured less than two thirds of the
applicable weight, the scanner gives an error and no score.

The results show the behavior of the live network. The scanner tries a request again,
but an unstable CDN can still change a check that is near a threshold between two runs.
For that reason the default of the CI gate is the `not-ready` tier, and not a score.
