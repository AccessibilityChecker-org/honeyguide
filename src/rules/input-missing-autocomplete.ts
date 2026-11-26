import { defineRule } from '../define-rule.js';
import { AGENT_IMPACT } from '../severity.js';
import { attribute, closestTag, perScan } from '../dom-utils.js';

/** A checkout or identity input has no `autocomplete` token, so an agent must guess its purpose. */
type Confidence = 'high' | 'low';

interface FieldHint {
  readonly pattern: RegExp;
  readonly token: string;
  readonly confidence: Confidence;
}

/**
 * A `high` field fails in a real checkout form, and a `low` field reports needs-review. Each
 * pattern matches full words of the identifier: `tel` must not match "hotel_name".
 */
const FIELD_HINTS: readonly FieldHint[] = [
  { pattern: /\be-?mail\b/i, token: 'email', confidence: 'high' },
  { pattern: /\b(?:first|given)\s?name\b|\bfname\b/i, token: 'given-name', confidence: 'high' },
  {
    pattern: /\b(?:last|family)\s?name\b|\bsurname\b|\blname\b/i,
    token: 'family-name',
    confidence: 'high',
  },
  { pattern: /\b(?:phone|tel|telephone|mobile)\b/i, token: 'tel', confidence: 'high' },
  {
    pattern: /\bstreet\b|\baddr(?:ess)?\s?(?:line)?\s?[12]\b|\bline\s?[12]\b/i,
    token: 'address-line1',
    confidence: 'high',
  },
  { pattern: /\b(?:zip|postal|postcode)\b/i, token: 'postal-code', confidence: 'high' },
  {
    pattern: /\bcard\s?number\b|\bcc\s?number\b|\bcreditcard\b/i,
    token: 'cc-number',
    confidence: 'high',
  },
  { pattern: /\bcc\s?exp\w*\b|\bexpir\w*\b/i, token: 'cc-exp', confidence: 'high' },
  {
    pattern: /\b(?:cvc|cvv|csc)\b|\bsecurity\s?code\b/i,
    token: 'cc-csc',
    confidence: 'high',
  },
  { pattern: /\baddress\b/i, token: 'address-line1', confidence: 'low' },
  { pattern: /\b(?:city|town|locality)\b/i, token: 'address-level2', confidence: 'low' },
  { pattern: /\b(?:state|province|region)\b/i, token: 'address-level1', confidence: 'low' },
  { pattern: /\bcountry\b/i, token: 'country', confidence: 'low' },
  { pattern: /\bname\b/i, token: 'name', confidence: 'low' },
];

/**
 * The autofill tokens that identify the purpose of a field. `on` names no purpose.
 *
 * @see https://html.spec.whatwg.org/multipage/form-control-infrastructure.html#autofill
 */
const AUTOFILL_DETAIL_TOKENS: ReadonlySet<string> = new Set([
  'name',
  'honorific-prefix',
  'given-name',
  'additional-name',
  'family-name',
  'honorific-suffix',
  'nickname',
  'username',
  'new-password',
  'current-password',
  'one-time-code',
  'organization-title',
  'organization',
  'street-address',
  'address-line1',
  'address-line2',
  'address-line3',
  'address-level4',
  'address-level3',
  'address-level2',
  'address-level1',
  'country',
  'country-name',
  'postal-code',
  'cc-name',
  'cc-given-name',
  'cc-additional-name',
  'cc-family-name',
  'cc-number',
  'cc-exp',
  'cc-exp-month',
  'cc-exp-year',
  'cc-csc',
  'cc-type',
  'transaction-currency',
  'transaction-amount',
  'language',
  'bday',
  'bday-day',
  'bday-month',
  'bday-year',
  'sex',
  'url',
  'photo',
  'tel',
  'tel-country-code',
  'tel-national',
  'tel-area-code',
  'tel-local',
  'tel-local-prefix',
  'tel-local-suffix',
  'tel-extension',
  'email',
  'impp',
]);

/** The detail tokens that can have a `home`, `work`, `mobile`, `fax` or `pager` modifier. */
const CONTACT_TOKENS = /^(?:tel(?:-[a-z-]+)?|email|impp)$/;
const ADDRESS_MODIFIERS: ReadonlySet<string> = new Set(['shipping', 'billing']);
const CONTACT_MODIFIERS: ReadonlySet<string> = new Set(['home', 'work', 'mobile', 'fax', 'pager']);

/**
 * True when the value follows the autofill detail grammar. No browser fills `email shipping`.
 *
 * @see
 * https://html.spec.whatwg.org/multipage/form-control-infrastructure.html#autofill-detail-tokens
 */
export function namesFieldPurpose(value: string): boolean {
  const tokens = value
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter((token) => token !== '');
  if (tokens[tokens.length - 1] === 'webauthn') tokens.pop();
  return detailTokenIsValid(tokens);
}

function detailTokenIsValid(tokens: readonly string[]): boolean {
  let index = 0;
  if (tokens[index]?.startsWith('section-') === true) index += 1;
  if (ADDRESS_MODIFIERS.has(tokens[index] ?? '')) index += 1;
  const contactModifier = CONTACT_MODIFIERS.has(tokens[index] ?? '');
  if (contactModifier) index += 1;

  const detail = tokens[index];
  if (detail === undefined || index !== tokens.length - 1) return false;
  if (!AUTOFILL_DETAIL_TOKENS.has(detail)) return false;
  return !contactModifier || CONTACT_TOKENS.test(detail);
}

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

/** The number of identity fields that makes a form a checkout or address form. */
const CHECKOUT_FORM_THRESHOLD = 3;

/** The label for each `for=` value. `element.labels` in jsdom walks the tree on each call. */
type LabelIndex = ReadonlyMap<string, Element>;

const EMPTY_INDEX: LabelIndex = new Map();

interface CachedIndex {
  readonly labelCount: number;
  /** One indexed label, to detect a full re-render. */
  readonly witness: Element | null;
  readonly index: LabelIndex;
}

const labelIndexes = new WeakMap<Document, CachedIndex>();

/**
 * The index of a document, built once. The label count and the witness show a re-render. A partial
 * re-render that keeps both loses label text, which can hide a hint but cannot invent one.
 */
function labelIndexFor(doc: Document | null): LabelIndex {
  if (doc === null) return EMPTY_INDEX;
  const labelCount = doc.getElementsByTagName('label').length;
  if (labelCount === 0) return EMPTY_INDEX;

  const cached = labelIndexes.get(doc);
  if (cached?.labelCount === labelCount && isLiveIndex(cached)) return cached.index;

  const index = new Map<string, Element>();
  for (const label of doc.querySelectorAll('label[for]')) {
    const target = label.getAttribute('for');
    // The first label wins, as a browser resolves a duplicate id.
    if (target !== null && target !== '' && !index.has(target)) index.set(target, label);
  }
  const witness = index.values().next().value ?? null;
  labelIndexes.set(doc, { labelCount, witness, index });
  return index;
}

function isLiveIndex(cached: CachedIndex): boolean {
  return cached.witness === null || cached.witness.isConnected;
}

function labelText(node: Element, labels: LabelIndex): string {
  if (node.id !== '') {
    const label = labels.get(node.id);
    // The text is read now, so a changed label gives its new text.
    if (label !== undefined && isStillBound(label, node.id)) return label.textContent ?? '';
  }
  const wrapping = closestTag(node, 'label');
  return wrapping === null ? '' : (wrapping.textContent ?? '');
}

function isStillBound(label: Element, id: string): boolean {
  return label.isConnected && label.getAttribute('for') === id;
}

/** The words of the identifier, separated: `hotel_name` becomes `hotel name`. */
function tokenised(part: string): string {
  return part
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_\-.:[\]/]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function fieldSignature(node: Element, labels: LabelIndex): string {
  return [
    attribute(node, 'name'),
    node.id,
    attribute(node, 'placeholder'),
    attribute(node, 'aria-label'),
    labelText(node, labels),
  ]
    .map((part) => tokenised(part))
    .filter((part) => part !== '')
    .join(' ');
}

function matchingHint(node: Element, labels: LabelIndex): FieldHint | undefined {
  const signature = fieldSignature(node, labels);
  return FIELD_HINTS.find((hint) => hint.pattern.test(signature));
}

const FIELD_TAGS: ReadonlySet<string> = new Set(['INPUT', 'TEXTAREA', 'SELECT']);

/**
 * Is this input in a form with at least `CHECKOUT_FORM_THRESHOLD` identity fields? The walk stops
 * at the threshold, and the answer is kept for one scan.
 */
function isCheckoutForm(node: Element, labels: LabelIndex): boolean {
  const form = closestTag(node, 'form');
  if (form === null) return false;
  // A walk for each field of a flat form costs the square of the field count.
  const known = checkoutForms();
  let answer = known?.get(form);
  if (answer === undefined) {
    answer = hasIdentityFields(form, labels);
    known?.set(form, answer);
  }
  return answer;
}

const checkoutForms = perScan(() => new WeakMap<Element, boolean>());

function hasIdentityFields(form: Element, labels: LabelIndex): boolean {
  let found = 0;
  const pending: Element[] = [form];
  while (pending.length > 0) {
    const current = pending.pop();
    if (current === undefined) break;
    if (current !== form && FIELD_TAGS.has(current.tagName) && isIdentityField(current, labels)) {
      found += 1;
      if (found >= CHECKOUT_FORM_THRESHOLD) return true;
    }
    for (let child = current.firstElementChild; child !== null; child = child.nextElementSibling) {
      pending.push(child);
    }
  }
  return false;
}

function isIdentityField(field: Element, labels: LabelIndex): boolean {
  const type = (attribute(field, 'type') || 'text').toLowerCase();
  if (NON_IDENTITY_INPUT_TYPES.has(type)) return false;
  return matchingHint(field, labels) !== undefined;
}

export const inputMissingAutocomplete = defineRule({
  id: 'input-missing-autocomplete',
  name: 'Checkout input missing autocomplete',
  agentImpact: AGENT_IMPACT.SERIOUS,
  failureCode: 'F3',
  wcag: '1.3.5 Identify Input Purpose',
  // The country and address-level1 hints describe fields that are almost always a `<select>`.
  selector:
    'input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="checkbox"]):not([type="radio"]), textarea, select',
  matches(node: Element): boolean {
    const type = (attribute(node, 'type') || 'text').toLowerCase();
    if (type === 'password' || type === 'search' || type === 'file') return false;
    return matchingHint(node, labelIndexFor(node.ownerDocument)) !== undefined;
  },
  evaluate(node: Element) {
    const labels = labelIndexFor(node.ownerDocument);
    const token = attribute(node, 'autocomplete').trim().toLowerCase();
    const expected = matchingHint(node, labels);
    const inCheckoutForm = isCheckoutForm(node, labels);
    this.data({
      expected: expected?.token,
      confidence: expected?.confidence,
      autocomplete: token === '' ? null : token,
      inCheckoutForm,
    });

    if (namesFieldPurpose(token)) return true;
    // `off`, `on` and each value that is not an autofill token name no purpose.
    if (token !== '' && inCheckoutForm) return false;
    if (token !== '') return undefined;
    if (expected?.confidence === 'high' && inCheckoutForm) return false;
    return undefined; // a single field or a low-confidence field: needs review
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
