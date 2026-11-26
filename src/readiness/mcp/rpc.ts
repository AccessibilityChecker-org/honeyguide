import type { HttpClient, HttpResponse } from '../../net/http-client.js';
import { originOf } from '../../net/http-client.js';
import { asRecord, asString, parseJsonValue } from '../../validate.js';
import { readSseMessage } from './sse.js';

export const PROTOCOL_VERSION = '2025-06-18';

const RESPONSE_CAP = 512 * 1024;

export interface RpcOutcome {
  readonly ok: boolean;
  readonly status: number;
  readonly headers: HttpResponse['headers'];
  readonly result: Readonly<Record<string, unknown>> | null;
  readonly errorCode: number | null;
  readonly errorMessage: string | null;
  readonly sse: boolean;
}

/** A random id, so concurrent scans in one process share no state. */
function freshId(): number {
  return Math.floor(Math.random() * 1e9) + 1;
}

export interface RpcCall {
  readonly endpoint: string;
  readonly method: string;
  readonly params: unknown;
  readonly sessionId?: string | null;
}

/** Only the origin of the endpoint: a 307 carries the method, the body and the session id. */
export function endpointOrigins(endpoint: string): readonly string[] {
  const origin = originOf(endpoint);
  return origin === null ? [] : [origin];
}

export async function rpc(http: HttpClient, call: RpcCall): Promise<RpcOutcome> {
  const id = freshId();
  const sessionId = call.sessionId ?? null;
  const response = await http.postJson(
    call.endpoint,
    { jsonrpc: '2.0', id, method: call.method, params: call.params },
    {
      headers: {
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': PROTOCOL_VERSION,
        ...(sessionId === null ? {} : { 'mcp-session-id': sessionId }),
      },
      maxBytes: RESPONSE_CAP,
      noRetry: true,
      allowedOrigins: endpointOrigins(call.endpoint),
    },
  );

  const sse = response.headers.text('content-type').includes('text/event-stream');
  const message = sse ? readSseMessage(response.body, id) : asRecord(parseJsonValue(response.body));
  if (message === undefined) {
    const failure = response.failure?.message ?? `unparseable response (HTTP ${response.status})`;
    return emptyOutcome(response, failure, sse);
  }
  return readOutcome(response, message, sse);
}

function emptyOutcome(response: HttpResponse, failureMessage: string, sse: boolean): RpcOutcome {
  return {
    ok: false,
    status: response.status,
    headers: response.headers,
    result: null,
    errorCode: null,
    errorMessage: failureMessage,
    sse,
  };
}

function readOutcome(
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
