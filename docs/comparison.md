# Sample scores and a comparison with Lighthouse

## Sample results

The maintainers scanned these sites on 2026-11-17 with `npx honeyguide <site> --json`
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
