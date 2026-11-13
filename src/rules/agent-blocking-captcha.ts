import { defineRule } from '../define-rule.js';
import { AGENT_IMPACT } from '../severity.js';
import { attribute } from '../dom-utils.js';

/**
 * A CAPTCHA or bot-challenge widget is present in the DOM. Most autonomous
 * agents are hard-blocked by these by design and cannot (and should not) solve
 * them, so any task path running through one is a dead end.
 *
 * Detects explicit INTERACTIVE challenge widgets (reCAPTCHA v2 checkbox,
 * hCaptcha, Cloudflare Turnstile), not the invisible reCAPTCHA v3 badge, which
 * does not block.
 */
const CHALLENGE_SELECTORS = [
  '.g-recaptcha:not(.grecaptcha-badge)',
  '.h-captcha',
  '.cf-turnstile',
  'iframe[src*="recaptcha/api2"]',
  'iframe[src*="hcaptcha.com"]',
  'iframe[src*="challenges.cloudflare.com"]',
  'iframe[title*="captcha"]',
  'iframe[title*="CAPTCHA"]',
  '[data-sitekey]:not(.grecaptcha-badge)',
];

function detectVendor(node: Element): string {
  const haystack = [attribute(node, 'src'), attribute(node, 'class'), attribute(node, 'title')]
    .join(' ')
    .toLowerCase();
  if (haystack.includes('recaptcha')) return 'reCAPTCHA';
  if (haystack.includes('hcaptcha')) return 'hCaptcha';
  if (haystack.includes('turnstile') || haystack.includes('cloudflare')) {
    return 'Cloudflare Turnstile';
  }
  return 'CAPTCHA';
}

export const agentBlockingCaptcha = defineRule({
  id: 'agent-blocking-captcha',
  name: 'Agent-blocking CAPTCHA',
  agentImpact: AGENT_IMPACT.SERIOUS,
  failureCode: 'F7',
  wcag: null,
  selector: CHALLENGE_SELECTORS.join(', '),
  matches(node: Element): boolean {
    // Exclude the non-blocking invisible reCAPTCHA v3 badge.
    return !attribute(node, 'class').includes('grecaptcha-badge');
  },
  evaluate(node: Element) {
    this.data({ vendor: detectVendor(node) });
    return false; // an interactive challenge on the path means the agent is blocked
  },
  messages: {
    fail: 'A CAPTCHA / bot challenge ({{vendor}}) is on this path. Most autonomous agents are hard-blocked here and cannot proceed.',
  },
  rationale:
    'CAPTCHAs and bot-challenge widgets exist to stop automation, so an agent acting for a user is blocked at exactly the step it needs to complete. Unlike a human, it cannot fall back to solving the challenge. Any critical flow gated by one is unreachable to agents.',
  remediation:
    'Do not place CAPTCHAs on core task paths (browse, add to cart, checkout). Prefer invisible risk scoring, allow verified or authenticated agents, or move the challenge off the critical path and escalate only on genuine risk signals.',
  references: ['https://developers.cloudflare.com/turnstile/', 'https://www.w3.org/TR/turingtest/'],
});
