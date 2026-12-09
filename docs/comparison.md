# Sample scores, and a comparison with Lighthouse and isitagentready.com

## Sample results

We scanned these sites on 2026-11-17 with `npx honeyguide <site> --json`
(scoring version 3). A live site changes, so a new scan can give a different result.

| Site                 | Score | Tier                      |
| -------------------- | ----- | ------------------------- |
| github.com           | 86.1  | agent-ready               |
| danluu.com           | 55.2  | operable (readable floor) |
| google.com           | 49.5  | struggling                |
| news.ycombinator.com | 47.4  | struggling                |
| example.com          | 37    | not-ready                 |

danluu.com gets a low score for the newer agent surfaces. The readable floor keeps it at
`operable`, because an agent can read it. Hacker News gets no floor: it answered HTTP 419
to the `ChatGPT-User` user agent, so `agent-ua-reachability` is `partial`.

The raw HTML of google.com has 176 characters of text. The evidence string of
`server-rendered-content` gives that number, so you can check it. example.com has almost
no content, and the tier shows that.

## The Agentic Browsing category of Lighthouse

Lighthouse 13.3.0 (released on 2026-05-07) added the
[Agentic Browsing category](https://developer.chrome.com/docs/lighthouse/agentic-browsing/scoring)
to its default configuration. The Chrome documentation calls the category experimental.
It has six audits in four areas: llms.txt, WebMCP, the accessibility tree, and cumulative
layout shift. The facts below are from the source of Lighthouse 13.3.0.

| Area                                                                                                               | Lighthouse Agentic Browsing                                                       | Honeyguide                                                                                                                     |
| ------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| llms.txt                                                                                                           | presence, an H1, one link or more, and 50 characters or more                      | presence, the format, and whether up to 3 of its links give content                                                            |
| WebMCP                                                                                                             | the tools that the page registers in a browser, form coverage and schema validity | the route (form annotations with a count, an in-page script, a platform declaration, a manifest), and a hook for runtime tools |
| Accessibility tree                                                                                                 | one audit of the quality of the tree                                              | 8 element-level rules that name each node with a barrier                                                                       |
| Cumulative layout shift                                                                                            | measured in the browser                                                           | not tested (the scanner fetches the HTML and does not render the page)                                                         |
| Crawler access, server rendering, structured data, trust pages, API contracts, OAuth discovery, commerce protocols | not tested                                                                        | 37 checks                                                                                                                      |
| MCP server quality                                                                                                 | not tested                                                                        | the `--probe` suite                                                                                                            |

Lighthouse runs in a browser on one page. Honeyguide runs from a terminal or CI on a site,
and has the element-level rules too.

## Cloudflare's isitagentready.com

Cloudflare published its Agent Readiness score and the scanner
[isitagentready.com](https://isitagentready.com/) on 2026-04-17
([announcement](https://blog.cloudflare.com/agent-readiness/)). The facts below are from
that post and the scanner's homepage, read on 2026-12-09.

| Area                   | isitagentready.com                                                                                                                                                                                                                                     | Honeyguide                                                                                                                                                                                                                                                                |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| What it checks         | Agent standards a site publishes: robots.txt and its AI rules, sitemap, Link headers, Markdown for agents, Content Signals, Web Bot Auth, Agent Skills, API Catalog, OAuth discovery, MCP Server Card, WebMCP. Commerce protocols run and do not count | Most of the same standards (as `ai-crawler-access`, `sitemap`, `markdown-negotiation`, `content-signals`, `web-bot-auth`, `agent-skills`, `api-catalog`, `oauth-discovery`, `mcp-discovery`, `webmcp`, `ucp` and more), plus whether an agent can reach and read the site |
| Agent user agents      | not stated                                                                                                                                                                                                                                             | `agent-ua-reachability` fetches the homepage as five AI agents, to find a firewall that blocks them                                                                                                                                                                       |
| Content an agent reads | Markdown negotiation; llms.txt only in a custom scan                                                                                                                                                                                                   | server rendering, interior pages, headings, landmarks, link text, image text, llms.txt and its quality                                                                                                                                                                    |
| Element level          | not stated: the checks are files, endpoints and headers                                                                                                                                                                                                | 8 DOM rules (`--dom`) that name each element with a barrier                                                                                                                                                                                                               |
| Scoring                | a level for the site; the weights are not published as far as we found                                                                                                                                                                                 | 0 to 100 with published weights and tier rules ([readiness.md](./readiness.md))                                                                                                                                                                                           |
| Where it runs          | hosted: the website, an MCP server, and an option of Cloudflare's URL Scanner API                                                                                                                                                                      | anywhere: a CLI, a library, a GitHub Action, SARIF for code scanning, and the `--fail-on` and `--baseline` gates                                                                                                                                                          |
| Source                 | no public repository of the scanner found                                                                                                                                                                                                              | MIT, this repository                                                                                                                                                                                                                                                      |
| Live MCP server        | finds the server card                                                                                                                                                                                                                                  | `--probe` opens a session and grades the contract of the server                                                                                                                                                                                                           |

The two tools work well together. isitagentready.com tracks the newest agent standards
and Cloudflare's own ones closely, and its fixes come as prompts for a coding agent.
Honeyguide runs in CI on each change, shows its evidence and weights, and adds the
element-level rules. The DOM rules were compared with recorded runs of a scripted
browser agent on 108 stores; [validation.md](./validation.md) gives the method and its
limits. If the two disagree on a site, we want to know: open an issue with both results.

## What Honeyguide does not test

These tests need a service, an external API or a browser. Honeyguide does not do them:

- Search discoverability (does your brand come up for relevant queries). This test needs a
  search backend.
- Presence in a knowledge graph, for example Wikipedia or Wikidata. This test needs an
  external API.
- Metrics of a rendered page, for example cumulative layout shift. These tests need a
  browser. Lighthouse measures them.
- Live journeys of an AI agent. These tests need a model. Honeyguide compares its rules
  with recorded agent runs instead ([validation](./validation.md)).
- Hosted dashboards, score history and leaderboards. These are product features, not
  features of a library.

## Run a scan yourself

```bash
npx honeyguide <site> --json > report.json
```

Each evidence string names what the scanner fetched and measured. If you get a different
result on the same site, open an issue with both reports.
