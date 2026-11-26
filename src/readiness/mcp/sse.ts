import type { HttpResponse } from '../../net/http-client.js';
import { asRecord, asString, parseJsonValue } from '../../validate.js';
import type { RpcOutcome } from './rpc.js';

export function readOutcome(
  response: HttpResponse,
  message: Readonly<Record<string, unknown>>,
  sse: boolean,
): RpcOutcome {
  const error = asRecord(message['error']);
  const result = asRecord(message['result']) ?? null;
  const code = error?.['code'];
  return {
    ok: response.ok && result !== null,
    status: response.status,
    headers: response.headers,
    result,
    errorCode: typeof code === 'number' ? code : null,
    errorMessage: asString(error?.['message']) ?? null,
    sse,
  };
}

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
