# honeyguide-client-rendered-shell

**Client-rendered shell (invisible to non-JS agents)**. 🟠 serious


## What it checks
Client-rendered shell (invisible to non-JS agents): a barrier that can stop an AI agent.

## Why it matters to agents
Fetch-based agents and many crawlers do not run JavaScript. A single-page-app shell that renders content only after hydration serves them an empty page: no products, prices or copy. Browser-based agents fare better, so this is flagged for review rather than failed outright.

## How to fix it
Server-side render or prerender the content, price and structured data so the initial HTML is meaningful without client JavaScript. Test by fetching the page with JavaScript disabled.

## Result type
This rule reports **needs review (incomplete)**.

## References
- https://developers.google.com/search/docs/crawling-indexing/javascript/javascript-seo-basics

---
_Part of [Honeyguide](../../README.md): agent-accessibility rules for AI agents. Generated from the rule registry; edit `src/rules/client-rendered-shell.ts`, not this file._
