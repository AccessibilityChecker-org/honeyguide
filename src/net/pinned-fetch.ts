/**
 * A fetch that connects to the address the URL policy validated.
 *
 * The gap this closes: checking a hostname and then calling `fetch` leaves two
 * separate DNS resolutions, and nothing guarantees the second returns what the
 * first approved. Between them, a hostname can start resolving somewhere else
 * (DNS rebinding). So the socket is opened by a connector that substitutes
 * the policy-approved address for the hostname, and can substitute nothing
 * else.
 *
 * Everything above the socket is undici's — the same fetch Node ships — so
 * redirects, decompression, `204`/`205`/`304` handling, streaming and abort
 * behave exactly as they do for the platform `fetch`. Honeyguide used to build
 * its own `Response` over `node:http` here, and it returned gzip bytes as text
 * and crashed the process on a 205. That is what reimplementing a transport
 * costs, and it is why this file is now forty lines of policy and no protocol.
 *
 * TLS still verifies the certificate against the HOSTNAME: `servername` is set
 * from the URL, and `host` on the socket is the pinned address. Node checks
 * the certificate against `servername`, so nothing about certificate checking
 * is weakened.
 *
 * Node only. It is the default transport on Node; pass `options.fetch` to use
 * another.
 */

import type {
  Agent as UndiciAgent,
  buildConnector as UndiciBuildConnector,
  fetch as UndiciFetchFn,
} from 'undici';

type UndiciInit = NonNullable<Parameters<typeof UndiciFetchFn>[1]>;
type Connector = ReturnType<typeof UndiciBuildConnector>;
type ConnectOptions = Parameters<Connector>[0];
type ConnectCallback = Parameters<Connector>[1];
interface UndiciModule {
  readonly Agent: typeof UndiciAgent;
  readonly buildConnector: typeof UndiciBuildConnector;
  readonly fetch: typeof UndiciFetchFn;
}

/**
 * Loaded on first use rather than at module load, so `honeyguide/readiness`
 * still imports on a runtime without undici -- a caller supplying their own
 * `fetch` never needs it -- and a runtime that lacks Node's `net` gets a named
 * error from the one function that needs it, not from the import graph.
 */
async function loadUndici(): Promise<UndiciModule> {
  try {
    return await import('undici');
  } catch (error) {
    throw new UnsupportedEnvironmentError(
      "the pinned transport needs undici and Node's net module. On a runtime without them, pass your own fetch and enforce egress policy outside the process.",
      { cause: error },
    );
  }
}

import { UnsupportedEnvironmentError } from '../errors.js';
import type { FetchLike } from './http-client.js';
import { isIpLiteral, stripBrackets } from './ip.js';
import type { UrlPolicy } from './url-policy.js';

export interface PinnedFetchOptions {
  /** The policy whose approved addresses this fetch is allowed to reach. */
  readonly policy: UrlPolicy;
  /**
   * The time to open one connection, over all approved addresses together.
   * Default 10 000 ms, the connect timeout of undici.
   */
  readonly connectTimeoutMs?: number;
}

const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;

export interface PinnedFetch {
  readonly fetch: FetchLike;
  /** Close pooled connections. Call when the scan is over. */
  close(): Promise<void>;
}

/**
 * Hostname → the address every connection to it must use, while any request
 * to that hostname is in flight.
 *
 * First approval wins. Two concurrent requests to one hostname that resolved
 * to different addresses is exactly the situation pinning exists for, and the
 * connection pool keys on the hostname anyway: the second request rides the
 * first one's socket or opens another to the same address.
 */
class PinTable {
  private readonly pins = new Map<string, { addresses: readonly string[]; inFlight: number }>();

  claim(hostname: string, addresses: readonly string[]): () => void {
    const existing = this.pins.get(hostname);
    if (existing === undefined) this.pins.set(hostname, { addresses, inFlight: 1 });
    else existing.inFlight += 1;
    return () => {
      const current = this.pins.get(hostname);
      if (current === undefined) return;
      current.inFlight -= 1;
      if (current.inFlight <= 0) this.pins.delete(hostname);
    };
  }

  addressesFor(hostname: string): readonly string[] {
    return this.pins.get(hostname)?.addresses ?? [];
  }
}

/**
 * Build a fetch bound to the URL policy's decisions.
 *
 * @throws {UnsupportedEnvironmentError} on a runtime without undici or Node's `net`.
 */
export async function createPinnedFetch(options: PinnedFetchOptions): Promise<PinnedFetch> {
  const { Agent, buildConnector, fetch: undiciFetch } = await loadUndici();
  const pins = new PinTable();
  const connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;

  const agent = new Agent({
    connect: (connectOptions, callback) => {
      const hostname = stripBrackets(connectOptions.hostname);
      const approved = pins.addressesFor(hostname);
      if (approved.length === 0) {
        // Not a hostname this fetch approved: never invent a destination.
        const refusal = new UnsupportedEnvironmentError(
          `refusing to connect to ${hostname}: no policy-approved address is pinned for it`,
        );
        // Reported on a later tick, as a real connect failure is. undici 8 also
        // closes after a refusal in the same call, but undici 7 then left
        // `close()` pending after a cancelled body.
        queueMicrotask(() => {
          callback(refusal, null);
        });
        return;
      }
      connectToFirstReachable(
        {
          // undici 8 offers HTTP/2 by default. The scan keeps HTTP/1.1, so a
          // site sees the same requests as before the upgrade.
          connectorFor: (timeout) => buildConnector({ timeout, allowH2: false }),
          options: connectOptions,
          servername: hostname,
          addresses: approved,
          deadline: Date.now() + connectTimeoutMs,
        },
        callback,
      );
    },
  });

  const fetch: FetchLike = async (input, init) => {
    // Resolve and classify first; the address that survives is the only one
    // the socket is then permitted to use.
    const destination = await options.policy.assertAllowed(input);
    const hostname = stripBrackets(destination.url.hostname);
    // Every address the policy approved, in its order. The connector tries
    // them in turn: a host that publishes an AAAA record first would otherwise
    // be unreachable from an IPv4-only network, where the platform fetch's
    // happy-eyeballs would have quietly used the A record.
    const addresses = destination.addresses
      .map((entry) => stripBrackets(entry.address))
      .filter((address) => address !== '');
    if (addresses.length === 0) {
      throw new UnsupportedEnvironmentError(
        `the URL policy approved ${hostname} without returning an address to pin`,
      );
    }
    const release = pins.claim(hostname, addresses);
    try {
      // undici's `RequestInit` and the DOM's differ only in optionality
      // details under `exactOptionalPropertyTypes`; the values are the same.
      const request = { ...init, dispatcher: agent } as unknown as UndiciInit;
      const response = await undiciFetch(input, request);
      // The body streams after this returns. The pin is released now: the pool
      // already holds the socket to the approved address, and a later request
      // to the same hostname re-approves before it connects.
      return response as unknown as Response;
    } finally {
      release();
    }
  };

  return {
    fetch,
    close: async () => {
      await agent.close();
    },
  };
}

interface Attempt {
  readonly connectorFor: (timeoutMs: number) => Connector;
  readonly options: ConnectOptions;
  /** The hostname the certificate is checked against. */
  readonly servername: string;
  readonly addresses: readonly string[];
  /** When the attempt on the last address must end, in epoch milliseconds. */
  readonly deadline: number;
}

/**
 * Open a socket to the first approved address that accepts a connection.
 *
 * Only a failure to CONNECT moves on to the next address. Every candidate came
 * from the same policy decision, so trying the next one repeats an approved
 * choice; it never widens it.
 *
 * The addresses share one deadline, and each address gets an equal part of
 * the time that is left. An aborted request does not stop a connection
 * attempt, so a separate timeout per address kept the scan open long after
 * the request timed out. Node's own fallback gives each address but the last
 * 250 ms, which here would also have to cover the TLS handshake. The connect
 * timer of undici can fire about one second late, so no address starts after
 * the deadline.
 */
function connectToFirstReachable(attempt: Attempt, callback: ConnectCallback): void {
  const [address, ...remaining] = attempt.addresses;
  if (address === undefined) {
    callback(
      new Error(`no approved address for ${attempt.servername} accepted a connection`),
      null,
    );
    return;
  }
  // At least 1 ms: undici reads a timeout of 0 as no timeout.
  const timeout = Math.max(
    1,
    Math.floor((attempt.deadline - Date.now()) / attempt.addresses.length),
  );
  attempt.connectorFor(timeout)(
    {
      ...attempt.options,
      hostname: address,
      // The certificate is checked against the name, not the address. An IP
      // literal gets no server name (RFC 6066), and Node 26 refuses one.
      servername:
        attempt.options.servername ?? (isIpLiteral(attempt.servername) ? '' : attempt.servername),
    },
    // The callback's arguments are a tagged pair -- `[null, socket]` or
    // `[error, null]` -- so they are forwarded as the tuple they arrived as.
    (...outcome) => {
      if (outcome[0] !== null && remaining.length > 0 && Date.now() < attempt.deadline) {
        connectToFirstReachable({ ...attempt, addresses: remaining }, callback);
        return;
      }
      callback(...outcome);
    },
  );
}
