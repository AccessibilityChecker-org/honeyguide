/**
 * Text that is safe to write to a terminal.
 *
 * A terminal reads a control character as a command, and the scanned site
 * controls parts of a report and of an error text. The CLI adds its own colour
 * codes after this step, so a colour code from the site stays text.
 */

const CONTROL = /\p{Cc}/gu;
const NAMED: Readonly<Record<string, string>> = { '\n': '\\n', '\r': '\\r', '\t': '\\t' };

function hex(char: string): string {
  return char.charCodeAt(0).toString(16).padStart(2, '0');
}

/** `text` with each C0 and C1 control character, and DEL, in a visible form such as `\x1b`. */
export function printable(text: string): string {
  return text.replace(CONTROL, (char) => NAMED[char] ?? `\\x${hex(char)}`);
}

/** A copy of `value` with each string in it made printable. */
export function printableCopy<T>(value: T): T {
  if (typeof value === 'string') return printable(value) as T;
  if (Array.isArray(value)) return value.map(printableCopy) as T;
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [key, printableCopy(entry)]),
  ) as T;
}

/**
 * `value` as JSON. `JSON.stringify` escapes the C0 control characters and
 * leaves DEL and the C1 control characters as they are. They get a `\u`
 * escape here, which a JSON parser reads as the same character.
 */
export function toJson(value: unknown): string {
  return JSON.stringify(value, null, 2).replace(/[\u007f-\u009f]/g, (char) => `\\u00${hex(char)}`);
}
