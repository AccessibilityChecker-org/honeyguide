import type { HttpResponse } from '../../net/http-client.js';
import { isRecord } from '../../validate.js';

/** A successful JSON response with one of the required fields: `200 {}` is not discovery. */
export function isUsefulJsonDocument(
  response: HttpResponse | undefined,
  requiredFields: readonly string[],
): boolean {
  const parsed = parseJsonBody(response);
  if (!isRecord(parsed)) return false;
  if (Object.keys(parsed).length === 0) return false;
  if (requiredFields.length === 0) return true;
  return requiredFields.some((field) => hasMeaningfulValue(parsed[field]));
}

export function hasMeaningfulValue(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === 'string') return value.trim() !== '';
  if (Array.isArray(value)) return value.length > 0;
  if (isRecord(value)) return Object.keys(value).length > 0;
  return true;
}

export function parseJsonBody(response: HttpResponse | undefined): unknown {
  // A framework can answer unknown paths with a 404 and `{"name":"NotFoundError",...}`.
  if (response === undefined || !response.ok || response.body === '') return undefined;
  if (!/^\s*[[{]/.test(response.body)) return undefined;
  try {
    return JSON.parse(response.body);
  } catch {
    return undefined;
  }
}
