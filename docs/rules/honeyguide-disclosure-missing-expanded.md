# honeyguide-disclosure-missing-expanded

**Disclosure missing aria-expanded**. 🟡 moderate

> Related WCAG: 4.1.2 Name, Role, Value (informative)

## What it checks
Disclosure missing aria-expanded: a barrier that can stop an AI agent.

## Why it matters to agents
Agents poll the accessibility tree for state. A trigger with aria-haspopup but no aria-expanded reads as stateless: after clicking, the agent cannot confirm the menu opened. This degrades reliability but, per corpus validation, rarely blocks outright, so Honeyguide flags it for review. ARIA treats aria-expanded as optional, so conformance tools do not flag its absence at all.

## How to fix it
Add aria-expanded to the trigger and keep it in sync (true when the controlled menu or region is open, false when closed). Pair it with aria-controls pointing at the region.

## Result type
This rule reports **violations (and needs-review on ambiguous cases)**.

## References
- https://www.w3.org/WAI/ARIA/apg/patterns/disclosure/
- https://developer.mozilla.org/en-US/docs/Web/Accessibility/ARIA/Reference/Attributes/aria-expanded

---
_Part of [Honeyguide](../../README.md): agent-accessibility rules for AI agents. Generated from the rule registry; edit `src/rules/disclosure-missing-expanded.ts`, not this file._
