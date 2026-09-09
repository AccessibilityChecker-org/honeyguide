# honeyguide-agent-blocking-captcha

**Agent-blocking CAPTCHA**. 🟠 serious
 · Honeyguide taxonomy: F7

## What it checks
Agent-blocking CAPTCHA: a barrier that can stop an AI agent (F7).

## Why it matters to agents
CAPTCHAs and bot-challenge widgets exist to stop automation, so an agent acting for a user is blocked at exactly the step it needs to complete. Unlike a human, it cannot fall back to solving the challenge. Any critical flow gated by one is unreachable to agents.

## How to fix it
Do not place CAPTCHAs on core task paths (browse, add to cart, checkout). Prefer invisible risk scoring, allow verified or authenticated agents, or move the challenge off the critical path and escalate only on genuine risk signals.

## Result type
This rule reports **violations (and needs-review on ambiguous cases)**.

## References
- https://developers.cloudflare.com/turnstile/
- https://www.w3.org/TR/turingtest/

---
_Part of [Honeyguide](../../README.md): agent-accessibility rules for AI agents. Generated from the rule registry; edit `src/rules/agent-blocking-captcha.ts`, not this file._
