# Security

## Reporting a vulnerability

Email security@accessibilitychecker.org. We aim to respond within 72 hours. Please do not
open a public issue for anything exploitable.

## Two parts with different risks

**The DOM rules** (`import { scanDom }`) analyse a document that you already have. The DOM
rules send no request, read no file, start no process and evaluate no code. The only input
that you cannot trust is the document. When a rule throws, the engine reports the rule as
inconclusive.

**The readiness audit** (`honeyguide/readiness`, the CLI) sends HTTP requests to a site
that you name. A scanner that follows each URL that a site names can send requests to your
internal network (server-side request forgery). The controls below prevent this, and each
control has tests.

## What the scanner does not do

| Control                 | Behaviour                                                                                                                                                                                                                                                                                                                   |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Address policy          | The scanner resolves each host name and checks each address before it connects. It refuses loopback, private, link-local, carrier-grade NAT, multicast, reserved, documentation and cloud-metadata addresses, in IPv4, IPv6, IPv4-mapped IPv6 and NAT64 form. It refuses an IPv6 address outside global unicast (2000::/3). |
| Redirects               | The scanner follows each redirect itself and checks each hop against the same policy. A public origin cannot send the scanner to an internal address.                                                                                                                                                                       |
| Split DNS answers       | The scanner refuses a host name when one address of its answer is not allowed.                                                                                                                                                                                                                                              |
| Schemes and credentials | The scanner accepts only `http` and `https`. It refuses a URL with credentials in its authority.                                                                                                                                                                                                                            |
| Response size           | The scanner reads each body as a stream, counts the bytes and cancels the read at the limit. It does not trust `Content-Length`.                                                                                                                                                                                            |
| Total scan cost         | The scan has a deadline, a total byte budget and a request budget. You can set each limit, and the scanner applies each limit to each request.                                                                                                                                                                              |
| OpenAPI documents       | The library gets 3 seconds to resolve the `$ref` values of one document. The scanner does not validate a document when the squared lengths of its lists add up to more than 10 million (for one list, 3,162 objects). Thus a large document cannot stop the scan.                                                           |
| Failing origins         | A circuit breaker for each origin stops requests to a host that failed a number of times.                                                                                                                                                                                                                                   |
| Cancellation            | An `AbortSignal` that you pass stops the work in progress and the work in the queue.                                                                                                                                                                                                                                        |
| Active probes           | The scanner sends no POST request unless you pass `probe: true` or `--probe`.                                                                                                                                                                                                                                               |
| Probe endpoints         | Under `--probe`, the scanner sends requests to an MCP endpoint that the documents of the target name only when the endpoint has the same origin. A cross-origin endpoint gets a request only when you name its host (`probeEndpointHosts`), or when you pass `--probe-cross-origin`.                                        |
| Destructive probes      | To grade the error contract of a server, the probe calls a tool that does not exist. This probe needs a second option (`--probe-error-contract`).                                                                                                                                                                           |
| Probe redirects         | An active probe stays on the origin of the endpoint, so a 307 redirect cannot send the method, the body and the session id to another origin.                                                                                                                                                                               |
| Homepage redirect       | The target chooses the homepage redirect. Under `--probe`, the MCP session follows it only to `www.` or to HTTPS on the same host. The session goes to another site only when you name that host (`probeEndpointHosts`), or when you pass `--probe-cross-origin`.                                                           |
| Style sheets (`--dom`)  | The scan fetches each style sheet itself, with each control above. jsdom sends no request. The limits are 100 sheets, 4 MiB for one sheet, 8 MiB for one page, and 4 origins other than the page. A redirect goes only to an origin that the page names. `--no-style-sheets` turns the requests off.                        |
| Page cost (`--dom`)     | jsdom runs in a child process that sends no request. V8 stops the child process at a heap of 1,536 MB, and the command stops it at the deadline. Thus a page cannot use all memory or run without end. A `--max-old-space-size` value of the user does not change the limit.                                                |
| Address pinning         | The scanner connects to the address that the policy approved, and does not resolve the name a second time. Pinning is on by default on Node. It is off when you give your own `fetch` or set `pinResolvedAddress: false`.                                                                                                   |

## Limits of these controls

On Node, the default transport prevents **DNS rebinding between the check and the
connection**. The transport resolves and checks a host name one time. A connector then
opens the socket to the approved address, and it cannot use another address. TLS still
verifies the certificate against the host name. Above the socket, the transport is undici,
the library that the `fetch` of Node uses.

When you give your own `fetch`, it replaces that transport, and the pinning stops. The
policy still checks each hop, but your `fetch` resolves the name again. Do this only when
your `fetch` applies an egress policy. Otherwise, set `pinResolvedAddress: true` and do not
give a `fetch`.

Use an egress firewall that denies internal ranges. On a runtime without the `net` module
of Node, the firewall is the only control.

**The scanner does not sanitise the content that it scans.** Evidence strings quote what a
site returned. A tool that shows a report must treat those strings as text that it cannot
trust.

**A report for a coding assistant.** A site can put an instruction in its text, and an
assistant that reads the report can follow it. `--format=markdown` puts each text of the
site in a code block of one line and 200 characters at most. A backtick, a line break, a
control character and each character that a person does not see become a visible escape.
Thus the text cannot end its code block or hide a part of itself. The report starts and
ends with a note that the quoted text is data. This does not make the text safe: a model
still reads it, and it can follow an instruction in a code block. Do not give a report of
a site that you do not trust to an assistant that can run commands without your
approval. The text report and the `--json` report have no such quoting.

## Embedding the scanner in a service

Honeyguide has a library and a CLI. It has no HTTP service. A service needs
authentication, a rate limit, a concurrency limit and a bounded cache, and the package
cannot supply them.

If you make Honeyguide available over HTTP yourself, the library has these options:

```js
import { checkReadiness } from 'honeyguide/readiness';

const report = await checkReadiness(site, {
  allowedHosts: tenantDomains, // only scan what this tenant owns
  deadlineMs: 45_000, // bound the work per request
  maxRequests: 150,
  maxTotalBytes: 16 * 1024 * 1024,
  signal: request.signal, // stop when the caller disconnects
});
```

You must add these parts outside the library:

- authentication and authorisation
- a rate limit and a quota for each principal
- a bounded queue and a bounded cache
- generic error responses that do not show internal host names
- metrics on the scan rate, the egress destinations, the queue depth and the heap

## Supply chain

The package has six runtime dependencies:

- `parse5` (HTML)
- `robots-parser` (robots.txt)
- `dom-accessibility-api` (accessible names and the accessibility tree)
- `content-security-policy-parser` (CSP)
- `undici` (the transport)
- `@apidevtools/swagger-parser` (OpenAPI validation and `$ref` resolution)

`parse5` brings `entities`. The other four have no dependencies. swagger-parser brings
`ajv`, `json-schema-ref-parser` and five small packages. The scanner runs swagger-parser
with each external resolver off, so a `$ref` in a scanned document cannot read the network
or the disk.

- `scripts/check-package.mjs` fails CI and the release when the dependency list changes.
  Thus a new dependency needs a change to that script.
- The browser bundle contains only `dom-accessibility-api`.
- `axe-core` is an optional peer dependency. The package uses it only when you load the
  `honeyguide/axe` adapter.
- `jsdom` is a dev dependency. Only the `--dom` flag of the CLI needs it.
- Each GitHub Action in the workflows has a pinned commit SHA.
- The release job runs the type check, lint, format check, tests, the rule docs check
  and the package check on the tagged commit. It then publishes with npm provenance from
  a protected environment.

## Scope

Run the scanner against sites you operate or have permission to test.
