import type { CheckDefinition, CheckResult, ScanContext } from '../../scan-types.js';
import { hasMeaningfulValue } from '../../analysis/json.js';
import { isRecord } from '../../../validate.js';

/** A string, or the language-tagged form of JSON-LD: `{ "@value": "Acme", "@language": "en" }`. */
const isText = (value: unknown): boolean =>
  typeof value === 'string' || (isRecord(value) && typeof value['@value'] === 'string');

/**
 * The type that schema.org expects for each Organization property. In JSON-LD each property value
 * is a set, so an array of valid values is valid.
 */
const ORGANIZATION_FIELD_TYPES: Readonly<Record<string, readonly ((value: unknown) => boolean)[]>> =
  {
    name: [isText],
    url: [isText],
    logo: [isText, isRecord],
    sameAs: [isText],
    contactPoint: [isRecord],
    address: [isText, isRecord],
  };

function organizationFieldIsTyped(key: string, value: unknown): boolean {
  const accepted = ORGANIZATION_FIELD_TYPES[key];
  if (accepted === undefined) return true;
  const acceptsOne = (entry: unknown): boolean => accepted.some((accepts) => accepts(entry));
  return Array.isArray(value) ? value.length > 0 && value.every(acceptsOne) : acceptsOne(value);
}

function organizationSchema(context: ScanContext): CheckResult {
  const organization = context.jsonLd.organization;
  if (organization === null) {
    return {
      status: 'fail',
      evidence: `${context.page.url} has no Organization node in its JSON-LD`,
    };
  }
  const node = `the Organization node of ${context.page.url}`;
  // `contactPoint: {}` is present but empty, and `name: 42` has the wrong type.
  const has = (key: string): boolean =>
    hasMeaningfulValue(organization[key]) && organizationFieldIsTyped(key, organization[key]);
  const present = ['name', 'contactPoint', 'address', 'sameAs', 'logo', 'url'].filter(has);
  const missing = ['name', 'contactPoint', 'address', 'sameAs'].filter((key) => !has(key));

  if (missing.length === 0) {
    return { status: 'pass', evidence: `${node} has ${present.join(', ')}` };
  }
  return {
    status: 'partial',
    evidence: `${node} has ${present.length === 0 ? 'no field of the 6' : present.join(', ')}. Missing: ${missing.join(', ')}`,
  };
}

export const orgSchemaCompletenessCheck: CheckDefinition<'org-schema-completeness'> = {
  id: 'org-schema-completeness',
  name: 'Organization schema completeness',
  category: 'machine-content',
  bucket: 'extended',
  weight: 2,
  audiences: ['ai_search_visibility'],
  remediation:
    'Complete the Organization node: your name, how to contact you (contactPoint), your address (address), and your other profiles (sameAs). With few fields, an AI system cannot connect the data to your organisation.',
  run: organizationSchema,
};
