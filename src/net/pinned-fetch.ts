/**
 * A fetch that connects to the address that the URL policy validated. A hostname check followed by
 * `fetch` resolves DNS two times, and the second answer can differ (DNS rebinding). TLS still
 * verifies the certificate against the hostname. Node only.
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

/** Loaded on first use, so `honeyguide/readiness` imports on a runtime without undici. */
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
  readonly policy: UrlPolicy;
  /** The time to open one connection, over all approved addresses. Default 10 000 ms, as undici. */
  readonly connectTimeoutMs?: number;
}

const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;

export interface PinnedFetch {
  readonly fetch: FetchLike;
  /** Close the pooled connections. Call it when the scan is complete. */
  close(): Promise<void>;
}

/** The address that each connection to a hostname must use. The first approval wins. */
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
 * Build a fetch that follows the decisions of the URL policy.
 *
 * @throws {UnsupportedEnvironmentError} on a runtime without undici or the `net` module of Node.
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
        // This fetch did not approve the hostname, so the connector refuses it.
        const refusal = new UnsupportedEnvironmentError(
          `refusing to connect to ${hostname}: no policy-approved address is pinned for it`,
        );
        // Reported on a later tick, as a real connect failure: undici 7 leaves `close()` pending
        // otherwise.
        queueMicrotask(() => {
          callback(refusal, null);
        });
        return;
      }
      connectToFirstReachable(
        {
          // undici 8 offers HTTP/2 by default. The scan keeps HTTP/1.1.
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
    const destination = await options.policy.assertAllowed(input);
    const hostname = stripBrackets(destination.url.hostname);
    // Each approved address in turn: an IPv4-only network cannot reach a host by its AAAA record.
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
      // The `RequestInit` of undici and that of the DOM differ only in optional properties.
      const request = { ...init, dispatcher: agent } as unknown as UndiciInit;
      const response = await undiciFetch(input, request);
      // The pin is released now: the pool holds the socket to the approved address, and a later
      // request to the hostname gets a new approval before it connects.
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
  /** The hostname that the certificate must match. */
  readonly servername: string;
  readonly addresses: readonly string[];
  /** The time when the attempt on the last address must end, in epoch milliseconds. */
  readonly deadline: number;
}

/**
 * Open a socket to the first approved address that accepts a connection. Only a connect failure
 * moves to the next address, and each address comes from the same policy decision. The addresses
 * share one deadline, because an aborted request does not stop a connection attempt. The connect
 * timer of undici can fire about one second late, so no address starts after the deadline.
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
      // The certificate must match the name. An IP literal gets no server name (RFC 6066), and
      // Node 26 refuses one.
      servername:
        attempt.options.servername ?? (isIpLiteral(attempt.servername) ? '' : attempt.servername),
    },
    (...outcome) => {
      if (outcome[0] !== null && remaining.length > 0 && Date.now() < attempt.deadline) {
        connectToFirstReachable({ ...attempt, addresses: remaining }, callback);
        return;
      }
      callback(...outcome);
    },
  );
}
