import { asRecord, parseJsonValue } from '../../validate.js';

export function readSseMessage(
  body: string,
  wantedId: number,
): Readonly<Record<string, unknown>> | undefined {
  let fallback: Readonly<Record<string, unknown>> | undefined;
  for (const line of body.split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue;
    const frame = asRecord(parseJsonValue(line.slice(5).trim()));
    if (frame === undefined) continue;
    if (frame['id'] === wantedId) return frame;
    fallback ??= frame['result'] !== undefined || frame['error'] !== undefined ? frame : undefined;
  }
  return fallback;
}
