/**
 * Text that is safe for a terminal, which reads a control character from the site as a command. The
 * CLI adds its colour codes after this step, so a colour code from the site stays text.
 */

/** A bidirectional control character changes the order in which a terminal shows the text. */
const CONTROL = /[\\\p{Cc}\p{Bidi_Control}]/gu;
const JSON_UNESCAPED = /[\u007f-\u009f\p{Bidi_Control}]/gu;
const NAMED: Readonly<Record<string, string>> = {
  '\n': '\\n',
  '\r': '\\r',
  '\t': '\\t',
  '\\': '\\\\',
};
const BYTE_LIMIT = 0x100;
const BMP_LIMIT = 0x10000;

function hex(code: number, width: number): string {
  return code.toString(16).padStart(width, '0');
}

/** The visible form of one character, such as `\n`, `\x1b`, `\u202e` or `\u{e0041}`. */
export function visible(char: string): string {
  const named = NAMED[char];
  if (named !== undefined) return named;
  const code = char.codePointAt(0) ?? 0;
  if (code < BYTE_LIMIT) return `\\x${hex(code, 2)}`;
  return code < BMP_LIMIT ? `\\u${hex(code, 4)}` : `\\u{${hex(code, 0)}}`;
}

/**
 * `text` with each control character and each bidirectional control character in a visible form,
 * such as `\x1b`. A backslash becomes `\\`, so text from the site cannot spell a visible form.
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
 * `value` as JSON. `JSON.stringify` leaves DEL, the C1 control characters and the bidirectional
 * control characters as they are. They get a `\u` escape here, which RFC 8259 permits.
 */
export function toJson(value: unknown): string {
  return JSON.stringify(value, null, 2).replace(
    JSON_UNESCAPED,
    (char) => `\\u${hex(char.charCodeAt(0), 4)}`,
  );
}
