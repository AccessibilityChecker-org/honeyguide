import { defineRule } from '../define-rule.js';
import { AGENT_IMPACT } from '../severity.js';
import { attribute } from '../dom-utils.js';

/**
 * A checkout or identity input lacks an `autocomplete` token. Agents fill forms
 * by mapping a stored profile onto autocomplete tokens; without them the agent
 * has to guess a field's purpose from nearby text, which is slower, error-prone
 * and a leading cause of agent checkout abandonment.
 *
 * WCAG 1.3.5 requires autocomplete on certain fields at AA but never checks its
 * PRESENCE. Honeyguide flags the high-value fields specifically.
 */
type Confidence = 'high' | 'low';

interface FieldHint {
  readonly pattern: RegExp;
  readonly token: string;
  readonly confidence: Confidence;
}

/**
 * `high` fields hard-fail when they sit in a real checkout form. `low` fields
 * use broad patterns that also match non-identity inputs ("company name"), so
 * they report needs-review instead.
 */
const FIELD_HINTS: readonly FieldHint[] = [
  { pattern: /e-?mail/i, token: 'email', confidence: 'high' },
  { pattern: /first.?name|given.?name|fname/i, token: 'given-name', confidence: 'high' },
  { pattern: /last.?name|surname|family.?name|lname/i, token: 'family-name', confidence: 'high' },
  { pattern: /phone|tel|mobile/i, token: 'tel', confidence: 'high' },
  {
    pattern: /street|addr(ess)?.?line|address.?1|address.?2|line1|line2/i,
    token: 'address-line1',
    confidence: 'high',
  },
  { pattern: /zip|postal|postcode/i, token: 'postal-code', confidence: 'high' },
  { pattern: /card.?number|cc-?number|creditcard/i, token: 'cc-number', confidence: 'high' },
  { pattern: /cc-?exp|expir/i, token: 'cc-exp', confidence: 'high' },
  { pattern: /cvc|cvv|security.?code|csc/i, token: 'cc-csc', confidence: 'high' },
  { pattern: /(^|[^a-z])address([^a-z]|$)/i, token: 'address-line1', confidence: 'low' },
  { pattern: /city|town|locality/i, token: 'address-level2', confidence: 'low' },
  { pattern: /state|province|region/i, token: 'address-level1', confidence: 'low' },
  { pattern: /country/i, token: 'country', confidence: 'low' },
  { pattern: /(^|[^a-z])name([^a-z]|$)|full.?name/i, token: 'name', confidence: 'low' },
];

const NON_IDENTITY_INPUT_TYPES: ReadonlySet<string> = new Set([
  'hidden',
  'submit',
  'button',
  'checkbox',
  'radio',
  'search',
  'password',
  'file',
]);

/** Fields whose presence in numbers marks a form as a real checkout or address form. */
const CHECKOUT_FORM_THRESHOLD = 3;

function labelText(node: Element): string {
  const doc = node.ownerDocument;
  if (doc === null) return '';
  if (node.id !== '') {
    const label = doc.querySelector(`label[for="${cssEscape(node.id)}"]`);
    if (label !== null) return label.textContent ?? '';
  }
  const wrapping = node.closest('label');
  return wrapping === null ? '' : (wrapping.textContent ?? '');
}

function cssEscape(value: string): string {
  return value.replace(/["\\]/g, '\\$&');
}

function fieldSignature(node: Element): string {
  return [
    attribute(node, 'name'),
    node.id,
    attribute(node, 'placeholder'),
    attribute(node, 'aria-label'),
    labelText(node),
  ]
    .filter((part) => part !== '')
    .join(' ');
}

function matchingHint(node: Element): FieldHint | undefined {
  const signature = fieldSignature(node);
  return FIELD_HINTS.find((hint) => hint.pattern.test(signature));
}

/**
 * How many identity-type inputs share this input's form. This is what separates
 * a real address or checkout form from a stray newsletter or search field:
 * without it the rule fired forty times per homepage during corpus validation.
 */
function identityFieldCount(node: Element): number {
  const form = node.closest('form');
  if (form === null) return 1;
  let count = 0;
  for (const field of form.querySelectorAll('input, textarea, select')) {
    const type = (attribute(field, 'type') || 'text').toLowerCase();
    if (NON_IDENTITY_INPUT_TYPES.has(type)) continue;
    if (matchingHint(field) !== undefined) count += 1;
  }
  return count;
}

export default defineRule({
  id: 'input-missing-autocomplete',
  name: 'Checkout input missing autocomplete',
  agentImpact: AGENT_IMPACT.SERIOUS,
  failureCode: 'F3',
  wcag: '1.3.5 Identify Input Purpose',
  selector:
    'input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="checkbox"]):not([type="radio"]), textarea',
  matches(node: Element): boolean {
    const type = (attribute(node, 'type') || 'text').toLowerCase();
    if (type === 'password' || type === 'search' || type === 'file') return false;
    return matchingHint(node) !== undefined;
  },
  evaluate(node: Element) {
    const token = attribute(node, 'autocomplete').trim().toLowerCase();
    const expected = matchingHint(node);
    const inCheckoutForm = identityFieldCount(node) >= CHECKOUT_FORM_THRESHOLD;
    this.data({
      expected: expected?.token,
      confidence: expected?.confidence,
      autocomplete: token === '' ? null : token,
      inCheckoutForm,
    });

    if (token !== '' && token !== 'off') return true; // any real token present
    if (token === 'off') return inCheckoutForm ? false : undefined;
    if (expected?.confidence === 'high' && inCheckoutForm) return false;
    return undefined; // lone or low-confidence field: needs review
  },
  messages: {
    fail: 'This checkout/identity field has no autocomplete token (expected "{{expected}}"), so an agent cannot reliably fill it.',
    incomplete:
      'This field looks like it may collect identity/address data but has no autocomplete token: add one (expected "{{expected}}") if an agent should fill it.',
  },
  rationale:
    'Agents populate forms from a stored profile keyed on autocomplete tokens. Identity and payment fields without tokens force the agent to infer purpose from surrounding text, a common and well-documented cause of agent checkout failure.',
  remediation:
    'Add the correct HTML autocomplete token (email, given-name, family-name, tel, address-line1, address-level2, postal-code, cc-number, cc-exp, cc-csc). Never set autocomplete="off" on standard identity fields.',
  references: [
    'https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Attributes/autocomplete',
    'https://www.w3.org/WAI/WCAG22/Understanding/identify-input-purpose.html',
  ],
});
