import { defineRule } from '../define-rule.js';
import { AGENT_IMPACT } from '../severity.js';
import { attribute, closestTag, perScan } from '../dom-utils.js';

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
 *
 * Every pattern matches on TOKEN boundaries of the identifier, because these
 * were unanchored substring matches over `name + id + placeholder + aria-label
 * + label`: `tel` inside "hotel_name" made a hotel booking form's own field a
 * telephone field at high confidence, which hard-fails and demands
 * `autocomplete="tel"`. Likewise `city` inside "capacity", `state` inside
 * "estate_type", `tel` inside "telescope_model". The signature is split into
 * words before matching, so a pattern sees "hotel name" as two tokens and
 * "tel" matches neither.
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
 * The autofill tokens that actually identify a field's purpose.
 *
 * `on` only permits autofill; it says nothing about what the field holds, and
 * arbitrary text says less. Treating either as a purpose token hides exactly
 * the finding this rule exists to make.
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

/** Detail tokens that may carry a `home`/`work`/`mobile`/`fax`/`pager` contact modifier. */
const CONTACT_TOKENS = /^(?:tel(?:-[a-z-]+)?|email|impp)$/;
const ADDRESS_MODIFIERS: ReadonlySet<string> = new Set(['shipping', 'billing']);
const CONTACT_MODIFIERS: ReadonlySet<string> = new Set(['home', 'work', 'mobile', 'fax', 'pager']);

/**
 * True when the value names a field purpose a browser or agent can act on.
 *
 * The autofill detail grammar, in order: an optional `section-*`, an optional
 * `shipping`/`billing`, an optional contact modifier (allowed only before a
 * contact token), the detail token, and an optional trailing `webauthn`. Each
 * group at most once. Accepting the tokens in any order and combination
 * credited `email shipping` and `home given-name`, which no browser autofills.
 *
 * @see https://html.spec.whatwg.org/multipage/form-control-infrastructure.html#autofill-detail-tokens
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

/** Consume the optional prefixes in order; what remains must be exactly one detail token. */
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

/** Fields whose presence in numbers marks a form as a real checkout or address form. */
const CHECKOUT_FORM_THRESHOLD = 3;

/**
 * `for=` attribute value to the label carrying it, for one document.
 *
 * The two things it replaces both had problems. A `label[for="${id}"]`
 * selector built by interpolation threw `SyntaxError` on an id containing a
 * character no CSS string can carry. Looking labels up per field — whether by
 * querying again or through the platform's own `element.labels`, which jsdom
 * recomputes by walking the tree at 13ms a call — made `scan()` quadratic in
 * form size: 1,600 labelled fields cost 5 seconds of blocked synchronous work.
 */
type LabelIndex = ReadonlyMap<string, Element>;

const EMPTY_INDEX: LabelIndex = new Map();

interface CachedIndex {
  readonly labelCount: number;
  /** One indexed label, so a wholesale re-render can be spotted in O(1). */
  readonly witness: Element | null;
  readonly index: LabelIndex;
}

const labelIndexes = new WeakMap<Document, CachedIndex>();

/**
 * The index for a document, built once and reused.
 *
 * Two O(1) checks decide whether it is still good. The live count of `<label>`
 * elements catches one being added or removed. A witness — any one of the
 * indexed labels — catches a re-render that replaces the nodes while keeping
 * the count: without it, a framework re-rendering a form left every entry
 * detached, every field lost its label text, and the rule reported
 * `inapplicable` — "this page has no checkout inputs at all".
 *
 * Each entry is rechecked on read as well, and the label's text is read then
 * rather than cached, so a label that was retargeted or re-worded cannot
 * answer with something stale. What is left is a PARTIAL re-render that
 * preserves both the count and the witness: the fields whose labels were
 * replaced lose their label text, which weakens hint matching for those fields
 * and cannot invent one.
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
    // First one wins, matching how a browser resolves a duplicated id.
    if (target !== null && target !== '' && !index.has(target)) index.set(target, label);
  }
  const witness = index.values().next().value ?? null;
  labelIndexes.set(doc, { labelCount, witness, index });
  return index;
}

function isLiveIndex(cached: CachedIndex): boolean {
  return cached.witness === null || cached.witness.isConnected;
}

/** The text of the label bound to this field, by `for=` or by wrapping. */
function labelText(node: Element, labels: LabelIndex): string {
  if (node.id !== '') {
    const label = labels.get(node.id);
    // Read the text now, not when the index was built.
    if (label !== undefined && isStillBound(label, node.id)) return label.textContent ?? '';
  }
  const wrapping = closestTag(node, 'label');
  return wrapping === null ? '' : (wrapping.textContent ?? '');
}

function isStillBound(label: Element, id: string): boolean {
  return label.isConnected && label.getAttribute('for') === id;
}

/**
 * The identifier's words, separated so a pattern cannot match across a
 * boundary.
 *
 * `hotel_name` becomes `hotel name`, `telescopeModel` becomes `telescope
 * Model`, `estate-type` becomes `estate type`. A pattern like `/phone|tel/`
 * then needs a whole word, which is what it always meant.
 */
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
 * Does this input sit in a form with at least `CHECKOUT_FORM_THRESHOLD`
 * identity-type fields? That is what separates a real address or checkout form
 * from a stray newsletter or search box: without it the rule fired forty times
 * per homepage during corpus validation.
 *
 * Counts only as far as the threshold, over a walk that stops when it gets
 * there. `form.querySelectorAll('input, textarea, select')` materialises every
 * field and `matchingHint` was then run over all of them — once per node, for
 * an answer identical for every node in the form — so the rule was quadratic
 * in form size: 3,200 fields cost 42 seconds of blocked synchronous work
 * inside `scan()`, which has no deadline and no abort signal. The answer is
 * kept for one scan only, so a form that changes between two scans gets a new
 * answer.
 */
function isCheckoutForm(node: Element, labels: LabelIndex): boolean {
  const form = closestTag(node, 'form');
  if (form === null) return false;
  // The walk puts all the children of an element on the stack before it
  // stops, so a walk for each field of a flat form costs the square of the
  // field count.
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
  // `select` is here because `FIELD_TAGS` counts it toward the checkout
  // threshold and two of the hints — country and address-level1 — describe
  // fields that are almost always a `<select>`. Counting a tag the selector
  // never reaches meant those two hints could never fire.
  selector:
    'input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="checkbox"]):not([type="radio"]), textarea, select',
  matches(node: Element): boolean {
    const type = (attribute(node, 'type') || 'text').toLowerCase();
    if (type === 'password' || type === 'search' || type === 'file') return false;
    return matchingHint(node, labelIndexFor(node.ownerDocument)) !== undefined;
  },
  evaluate(node: Element) {
    // One index for this node and every field its form contains.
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

    if (namesFieldPurpose(token)) return true; // a real field-purpose token
    // `off` and `on` both refuse to say what the field is for, and so does any
    // other value that is not an autofill token.
    if (token !== '' && inCheckoutForm) return false;
    if (token !== '') return undefined;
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
