# honeyguide-ambiguous-control-name

**Ambiguous control name**. 🟠 serious

> Related WCAG: 2.4.4 Link Purpose (informative) · Honeyguide taxonomy: F1

## What it checks
Ambiguous control name: a barrier that can stop an AI agent (F1).

## Why it matters to agents
Agents disambiguate targets by accessible name. Names like "click here" or a bare arrow carry no task meaning and collide with other controls, causing wrong-click errors that compound across a flow. Context-dependent generics ("read more") are flagged for review rather than failed, per WCAG 2.4.4.

## How to fix it
Give each control a unique, purpose-describing name. "Add to cart", not "Add"; "Continue to shipping", not "Continue". Prefer visible text; use aria-label only when the visible text cannot carry the purpose.

## Result type
This rule reports **violations (and needs-review on ambiguous cases)**.

## References
- https://www.w3.org/WAI/WCAG22/Understanding/link-purpose-in-context.html
- https://www.nngroup.com/articles/ai-agents-as-users/

---
_Part of [Honeyguide](../../README.md): agent-accessibility rules for AI agents. Generated from the rule registry; edit `src/rules/ambiguous-control-name.ts`, not this file._
