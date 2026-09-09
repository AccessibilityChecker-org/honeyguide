# honeyguide-canvas-no-fallback

**Canvas without agent fallback**. 🟡 moderate

> Related WCAG: 1.1.1 Non-text Content (informative) · Honeyguide taxonomy: F6

## What it checks
Canvas without agent fallback: a barrier that can stop an AI agent (F6).

## Why it matters to agents
The accessibility tree cannot represent canvas pixels. Any meaning or interaction rendered only to canvas is invisible to a DOM-reading agent, which must fall back to vision. Because decorative canvases are common and indistinguishable statically, Honeyguide flags large unlabelled canvases for review rather than failing them.

## How to fix it
If the canvas is decorative, mark it aria-hidden="true" or role="presentation". If it carries content or controls, provide fallback DOM inside the <canvas> (real elements mirroring it) or render controls as actual DOM; at minimum add an accessible name and description.

## Result type
This rule reports **needs review (incomplete)**.

## References
- https://developer.mozilla.org/en-US/docs/Web/API/Canvas_API/Tutorial/Hit_regions_and_accessibility

---
_Part of [Honeyguide](../../README.md): agent-accessibility rules for AI agents. Generated from the rule registry; edit `src/rules/canvas-no-fallback.ts`, not this file._
