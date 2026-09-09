# honeyguide-nonsemantic-control

**Non-semantic control**. 🛑 blocker

> Related WCAG: 4.1.2 Name, Role, Value · Honeyguide taxonomy: F1

## What it checks
Non-semantic control: a barrier that can stop an AI agent (F1).

## Why it matters to agents
Browser agents plan clicks from the accessibility tree. A non-semantic element with a click handler is not represented as an actionable node, so the agent cannot target it: the same failure that hides the control from screen-reader users. Static analysis can only prove this for INLINE handlers; framework apps attach handlers via addEventListener, so those surface as needs-review through the cursor signal rather than as violations.

## How to fix it
Use a native <button> or <a href>, or add role="button" plus tabindex="0" and a keyboard handler. Native elements are always preferable.

## Result type
This rule reports **violations (and needs-review on ambiguous cases)**.

## References
- https://www.w3.org/WAI/ARIA/apg/patterns/button/
- https://www.nngroup.com/articles/ai-agents-as-users/

---
_Part of [Honeyguide](../../README.md): agent-accessibility rules for AI agents. Generated from the rule registry; edit `src/rules/nonsemantic-control.ts`, not this file._
