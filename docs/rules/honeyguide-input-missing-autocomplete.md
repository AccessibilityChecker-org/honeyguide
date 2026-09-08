# honeyguide-input-missing-autocomplete

**Checkout input missing autocomplete**. 🟠 serious

> Related WCAG: 1.3.5 Identify Input Purpose · Honeyguide taxonomy: F3

## What it checks
Checkout input missing autocomplete: a barrier that can stop an AI agent (F3).

## Why it matters to agents
Agents populate forms from a stored profile keyed on autocomplete tokens. Identity and payment fields without tokens force the agent to infer purpose from surrounding text, a common and well-documented cause of agent checkout failure.

## How to fix it
Add the correct HTML autocomplete token (email, given-name, family-name, tel, address-line1, address-level2, postal-code, cc-number, cc-exp, cc-csc). Never set autocomplete="off" on standard identity fields.

## Result type
This rule reports **violations (and needs-review on ambiguous cases)**.

## References
- https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Attributes/autocomplete
- https://www.w3.org/WAI/WCAG22/Understanding/identify-input-purpose.html

---
_Part of [Honeyguide](../../README.md): agent-accessibility rules for AI agents. Generated from the rule registry; edit `src/rules/input-missing-autocomplete.ts`, not this file._
