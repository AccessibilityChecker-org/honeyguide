/**
 * Text that is safe to write to a terminal.
 *
 * A terminal reads a control character as a command, and the scanned site
 * controls parts of a report and of an error text. The CLI adds its own colour
 * codes after this step, so a colour code from the site stays text.
 */

/**
 * A bidirectional control character changes the order in which a terminal
 * shows the text around it. Letters of a right-to-left script are not in this set.
 */
const CONTROL = /[\\\p{Cc}\p{Bidi_Control}]/gu;
const JSON_UNESCAPED = /[\u007f-\u009f\p{Bidi_Control}]/gu;
const NAMED: Readonly<Record<string, string>> = {
  '\n': '\\n',
  '\r': '\\r',
  '\t': '\\t',
  '\\': '\\\\',
};
const BYTE_LIMIT = 0x100;

function hex(code: number, width: number): string {
  return code.toString(16).padStart(width, '0');
}

function visible(char: string): string {
  const code = char.charCodeAt(0);
  return NAMED[char] ?? (code < BYTE_LIMIT ? `\\x${hex(code, 2)}` : `\\u${hex(code, 4)}`);
}

/**
 * `text` with each C0 and C1 control character, DEL, and each bidirectional
 * control character in a visible form, such as `\x1b` and `\u202e`. A backslash
 * becomes `\\`, so text from the site cannot spell a visible form.
 */
export function printable(text: string): string {
  return text.replace(CONTROL, visible);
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
 * leaves DEL, the C1 control characters and the bidirectional control
 * characters as they are. They get a `\u` escape here, which RFC 8259 permits
 * for each character and which a JSON parser reads as the same character.
 */
export function toJson(value: unknown): string {
  return JSON.stringify(value, null, 2).replace(
    JSON_UNESCAPED,
    (char) => `\\u${hex(char.charCodeAt(0), 4)}`,
  );
}
