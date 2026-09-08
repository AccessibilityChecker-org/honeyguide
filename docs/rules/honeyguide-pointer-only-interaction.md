# honeyguide-pointer-only-interaction

**Pointer-only interaction (experimental)**. 🟡 moderate

> Related WCAG: 2.1.1 Keyboard / 2.5.7 Dragging Movements (informative) · Honeyguide taxonomy: F4

## What it checks
Pointer-only interaction (experimental): a barrier that can stop an AI agent (F4).

## Why it matters to agents
Measured computer-use agents rarely hover-to-reveal or drag-and-drop; they click and read the DOM. Menus gated on :hover and actions reachable only by dragging are therefore often unreachable to an agent unless a single-pointer or keyboard alternative exists.

## How to fix it
Make hover-revealed content also open on click and keyboard focus (focus-within), with a focusable trigger and aria-expanded. For drag actions, provide a single-pointer alternative (buttons to move or reorder, a file picker for uploads) per WCAG 2.5.7.

## Result type
This rule reports **needs review (incomplete)**.

## References
- https://www.w3.org/WAI/WCAG22/Understanding/dragging-movements.html
- https://arxiv.org/abs/2602.09310

---
_Part of [Honeyguide](../../README.md): agent-accessibility rules for AI agents. Generated from the rule registry; edit `src/rules/pointer-only-interaction.ts`, not this file._
