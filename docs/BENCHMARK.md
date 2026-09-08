# Sample scores and comparisons

## Sample results

Real scans, reproducible with `npx honeyguide <site> --json` (snapshot 2026-08-27; live
sites drift):

| Site                 | Score | Tier                      |
| -------------------- | ----- | ------------------------- |
| glossier.com         | 83.2  | operable                  |
| github.com           | 80.6  | operable                  |
| news.ycombinator.com | 50.6  | operable (readable floor) |
| danluu.com           | 54.9  | operable (readable floor) |
| google.com           | 49.2  | struggling                |
| example.com          | 38.8  | not-ready                 |

A few of these are worth a second look. Hacker News and danluu.com score low on modern
agent surfaces but are perfectly usable by any agent, which is exactly what the readable
floor exists to say. google.com serves 65 characters of text without JavaScript; the
evidence string carries the measured number so you can check it rather than trust it.
example.com has almost nothing on it, and the tier says so.

## Lighthouse's Agentic Browsing category

Lighthouse 13.3 (May 2026) added an experimental
[Agentic Browsing category](https://developer.chrome.com/docs/lighthouse/agentic-browsing/scoring)
with four checks: llms.txt, WebMCP, accessibility-tree quality, and cumulative layout
shift. Good news for everyone working on this problem; when Chrome tests something, it
stops being a niche concern.

Where the two overlap and differ:

| Area                                                                                                                                   | Lighthouse Agentic Browsing | Honeyguide                                                                                                           |
| -------------------------------------------------------------------------------------------------------------------------------------- | --------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| llms.txt                                                                                                                               | presence                    | presence, format quality, and whether its links resolve                                                              |
| WebMCP                                                                                                                                 | presence                    | which route (declarative forms with a count, in-page registration, manifest), and an optional hook for runtime tools |
| Accessibility tree                                                                                                                     | aggregate quality           | 8 element-level rules that name the offending nodes                                                                  |
| CLS                                                                                                                                    | measured in the browser     | not covered (fetch-based scanner; needs a rendered page)                                                             |
| Crawler access, server rendering, structured data, trust pages, API contracts, OAuth discovery, commerce protocols, MCP server quality | not covered                 | 30+ checks                                                                                                           |

Different tools for different moments: Lighthouse runs in the browser you already have
open; Honeyguide runs from a terminal or CI against any URL, goes deeper on agent
surfaces, and adds the element-level layer. Run both.

## What Honeyguide deliberately does not test

Some checks in this space need infrastructure a zero-dependency library can't ship.
Listed here rather than silently absent:

- Search discoverability (does your brand come up for relevant queries): needs a search
  backend.
- Knowledge-graph presence (Wikipedia/Wikidata): needs an external API. Possibly an
  opt-in flag later.
- Rendered-page metrics like CLS: need a browser. Lighthouse has this covered.
- Live LLM agent journeys: need a model. Our answer to this is different anyway, the
  offline [validation loop](./validation.md) against recorded real-agent runs.
- Hosted dashboards, score history, leaderboards: product surface, not library surface.

## Reproducing

```bash
npx honeyguide <site> --json > report.json
```

Every evidence string names what was fetched and measured. A materially different verdict
on the same site is a bug report we want.
