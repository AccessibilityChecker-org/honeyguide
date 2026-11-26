import type { HttpClient, HttpResponse } from '../../net/http-client.js';
import type { EndpointCandidate } from './discovery.js';
import type { RpcOutcome } from './rpc.js';
import { PROTOCOL_VERSION, endpointOrigins, rpc } from './rpc.js';

export interface Session {
  readonly endpoint: string;
  readonly sessionId: string | null;
  readonly result: Readonly<Record<string, unknown>> | null;
  readonly sse: boolean;
  readonly legacySse: boolean;
}

export interface OpenOutcome {
  readonly session: Session | null;
  readonly authChallenge: { endpoint: string; challenge: string } | null;
  /** An endpoint answered HTTP 429, so "no endpoint answered" is not a finding. */
  readonly rateLimited: boolean;
}

const TOO_MANY_REQUESTS = 429;

function wasRateLimited(initialize: RpcOutcome, legacy: HttpResponse): boolean {
  return initialize.status === TOO_MANY_REQUESTS || legacy.failure?.kind === 'rate-limited';
}

export async function openSession(
  http: HttpClient,
  candidates: readonly EndpointCandidate[],
): Promise<OpenOutcome> {
  let authChallenge: { endpoint: string; challenge: string } | null = null;
  let rateLimited = false;

  for (const candidate of candidates) {
    const initialize = await rpc(http, {
      endpoint: candidate.url,
      method: 'initialize',
      params: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'honeyguide-readiness', version: '1.0' },
      },
    });

    if (initialize.status === 401 || initialize.status === 403) {
      const challenge = initialize.headers.get('www-authenticate');
      if (challenge !== undefined) {
        authChallenge ??= { endpoint: candidate.url, challenge };
        continue;
      }
    }
    if (initialize.ok && initialize.result !== null) {
      return {
        session: {
          endpoint: candidate.url,
          sessionId: initialize.headers.get('mcp-session-id') ?? null,
          result: initialize.result,
          sse: initialize.sse,
          legacySse: false,
        },
        authChallenge,
        rateLimited,
      };
    }

    // The legacy transport: a GET that the server answers with an event stream. Restricted to the
    // origins of the endpoint, as `rpc` is.
    const legacy = await http.get(candidate.url, {
      headers: { accept: 'text/event-stream' },
      maxBytes: 1024,
      noRetry: true,
      allowedOrigins: endpointOrigins(candidate.url),
    });
    if (legacy.headers.text('content-type').includes('text/event-stream')) {
      return {
        session: {
          endpoint: candidate.url,
          sessionId: null,
          result: null,
          sse: true,
          legacySse: true,
        },
        authChallenge,
        rateLimited,
      };
    }
    rateLimited ||= wasRateLimited(initialize, legacy);
  }
  return { session: null, authChallenge, rateLimited };
}

/**
 * Send the `notifications/initialized` notification, and report whether the server accepted it. The
 * Streamable HTTP transport requires the `Accept` header.
 *
 * @see https://modelcontextprotocol.io/specification/2025-06-18/basic/transports
 */
export async function notifyInitialized(http: HttpClient, session: Session): Promise<boolean> {
  const response = await http.postJson(
    session.endpoint,
    { jsonrpc: '2.0', method: 'notifications/initialized', params: {} },
    {
      headers: {
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': PROTOCOL_VERSION,
        ...(session.sessionId === null ? {} : { 'mcp-session-id': session.sessionId }),
      },
      maxBytes: 8192,
      noRetry: true,
      allowedOrigins: endpointOrigins(session.endpoint),
    },
  );
  // 202 and 204 are the usual answers. Each status below 400 means that the server accepted it.
  return response.status > 0 && response.status < 400;
}
