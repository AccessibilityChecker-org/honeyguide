# Security

## Reporting a vulnerability

Email security@accessibilitychecker.org. We aim to respond within 72 hours. Please do not
open a public issue for anything exploitable.

## Two surfaces, two threat models

**The DOM rules** (`import { scanDom }`) are static analysis over a document you already
have. No network, no filesystem, no subprocess, no dynamic evaluation. The only untrusted
input is the document itself, and the engine treats a rule that throws as inconclusive
rather than letting it fail the scan.

**The readiness audit** (`honeyguide/readiness`, the CLI) makes HTTP requests to a site
you name. That makes it a network client acting on your behalf, and a network client that
follows instructions from the site it is scanning is a server-side request forgery
primitive. The controls below exist because of that, and each one has tests under
`test/security/`.

## What the scanner will not do

| Control                 | Behaviour                                                                                                                                                                                                                                                                                                    |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Address policy          | Every destination is resolved and classified before connecting. Loopback, private, link-local, carrier-grade NAT, multicast, reserved, documentation and cloud-metadata addresses are refused, in IPv4, IPv6, IPv4-mapped IPv6 and NAT64 form. An IPv6 address outside global unicast (2000::/3) is refused. |
| Redirects               | Automatic redirect following is off. Each hop is revalidated against the same policy, so a public origin cannot redirect the scanner inward.                                                                                                                                                                 |
| Split DNS answers       | A hostname whose answer set contains **any** disallowed address is refused outright, rather than picking one answer and hoping.                                                                                                                                                                              |
| Schemes and credentials | Only `http` and `https`. A URL carrying credentials in its authority is refused.                                                                                                                                                                                                                             |
| Response size           | Bodies are read as a stream against a byte counter and the reader is cancelled at the cap. `Content-Length` is a hint, never trusted.                                                                                                                                                                        |
| Total scan cost         | A whole-scan deadline, a total byte budget and a request budget, all configurable, all enforced on every request.                                                                                                                                                                                            |
| OpenAPI documents       | The library gets 3 seconds to resolve the `$ref` values of one document, and the validator gets no list of more than 3,162 objects. A document that needs more is not validated, so it cannot hold the scan.                                                                                                 |
| Failing origins         | A per-origin circuit breaker stops the scan contacting a host that has already failed repeatedly.                                                                                                                                                                                                            |
| Cancellation            | An `AbortSignal` you pass stops in-flight and queued work.                                                                                                                                                                                                                                                   |
| Active probes           | Nothing is POSTed unless you pass `probe: true` / `--probe`.                                                                                                                                                                                                                                                 |
| Probe endpoints         | Under `--probe`, MCP endpoints that the **target's own documents** name are contacted only when same-origin. Cross-origin endpoints require you to name their hosts explicitly.                                                                                                                              |
| Destructive probes      | Grading a server's error contract means calling a nonexistent tool, so it is behind a second opt-in (`--probe-error-contract`).                                                                                                                                                                              |
| Probe redirects         | An active probe is confined to the endpoint's own origin, so a 307 cannot carry its method, body and session id to another origin.                                                                                                                                                                           |
| Homepage redirect       | The target chooses the homepage redirect, so under `--probe` the MCP session follows it to `www.` or to HTTPS on the same host only. It goes to another site only when you name that host.                                                                                                                   |
| Style sheets (`--dom`)  | The scan fetches each style sheet itself, with every control above; jsdom sends no request. At most 100 sheets, 4 MiB for one, 8 MiB for one page, and 4 origins other than the page. A redirect goes only to an origin that the page names. `--no-style-sheets` turns the requests off.                     |
| Page cost (`--dom`)     | jsdom runs in a child process that sends no request. V8 ends the child process at a heap of 1,536 MB, and the command ends it at the deadline, so a page cannot use all memory or run without end. A `--max-old-space-size` value of the user does not change the limit.                                     |
| Address pinning         | The connection is made to the address the policy approved, not resolved a second time. On by default on Node; off only when you supply your own `fetch`.                                                                                                                                                     |

## What it does not close

**DNS rebinding between validation and connection** is closed by default on Node: the
transport resolves and classifies a hostname once, and the socket is opened by a connector
that substitutes the approved address and can substitute nothing else. TLS still verifies
the certificate against the hostname, so nothing about certificate checking is weakened.
Everything above the socket is undici's — the same fetch Node ships.

Passing your own `fetch` replaces that transport, and with it the pinning: the policy still
validates every hop, but your fetch resolves the name again. Do that only when your fetch
already enforces egress policy, or set `pinResolvedAddress: true` and omit `fetch`.

An egress firewall that denies internal ranges remains the right control regardless, and
is the only answer on a runtime without Node's `net`.

**Content you scan is not sanitised.** Evidence strings quote what a site returned.
Anything that renders a report should treat those strings as untrusted text.

**A report for a coding assistant.** A site can put an instruction in its text, and an
assistant that reads the report can follow it. `--format=markdown` puts each text of the
site in a code block of one line and 200 characters at most. A backtick, a line break, a
control character and each character that a person does not see become a visible escape,
so the text cannot end its code block or hide a part of itself. The report starts and
ends with a note that the quoted text is data. This does not make the text safe: a model
still reads it, and it can follow an instruction in a code block. Do not give a report of
a site that you do not trust to an assistant that can run commands without your
approval. The text report and the `--json` report have no such quoting.

## Embedding the scanner in a service

Honeyguide ships a library and a CLI. It deliberately does **not** ship an HTTP service,
because the convenience version of one is always missing authentication, a rate limit, a
concurrency cap and a bounded cache, and shipping it would invite exactly the deployment
this file warns about.

If you expose Honeyguide over HTTP yourself, the library gives you the pieces and you own
the rest:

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

You still need, outside the library: authentication and authorisation, a rate limit and a
per-principal quota, a bounded queue, a bounded cache, generic error responses that do not
echo internal hostnames, and metrics on scan rate, egress destinations, queue depth and
heap.

## Supply chain

Six runtime dependencies, each a reference implementation of something this scanner must
get exactly right: `parse5` (HTML), `robots-parser` (robots.txt), `dom-accessibility-api`
(accessible names and the accessibility tree), `content-security-policy-parser` (CSP),
`undici` (the transport) and `@apidevtools/swagger-parser` (OpenAPI validation and
`$ref` resolution). The first five have no dependencies of their own; swagger-parser
brings `ajv` and `json-schema-ref-parser`. It is run with every external resolver
disabled, so a `$ref` in a scanned document can reach neither the network nor the disk.
`scripts/check-package.mjs` fails the build if the dependency list changes, so a new
dependency is a deliberate, reviewed act. The browser bundle carries only `dom-accessibility-api`. `axe-core`
is an optional peer dependency, used only if you load the `honeyguide/axe` adapter yourself;
`jsdom` is a dev dependency, needed only for the CLI's `--dom` flag. GitHub Actions are pinned to immutable
commit SHAs. Releases run the full quality gate against the exact tagged commit, assert
the package's file list, and publish with npm provenance from a protected environment.

## Scope

Run the scanner against sites you operate or have permission to test.
