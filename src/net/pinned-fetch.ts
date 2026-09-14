/**
 * A fetch implementation that connects to the address the policy validated.
 *
 * The gap this closes: checking a hostname and then calling `fetch` leaves two
 * separate DNS resolutions, and nothing guarantees the second returns what the
 * first approved. Between them, a hostname can start resolving somewhere else.
 * No portable `fetch` API exposes a hook for pinning the resolved address, so
 * on Node the connection is made directly instead, with a `lookup` that can
 * only ever return an address the policy already approved.
 *
 * TLS still verifies the certificate against the HOSTNAME, not the pinned
 * address, so this does not weaken certificate checking: `servername` and the
 * `Host` header both carry the original name.
 *
 * Node only. `checkReadiness` uses the global `fetch` by default; pass this as
 * `options.fetch` when the scanner accepts URLs from someone else.
 */

import type { ClientRequest, IncomingMessage } from 'node:http';
import type { LookupOptions } from 'node:dns';

import { UnsupportedEnvironmentError } from '../errors.js';
import type { FetchLike } from './http-client.js';
import type { UrlPolicy } from './url-policy.js';

/**
 * Node's lookup callback has two shapes.
 *
 * With `options.all` it expects an array of `{ address, family }`; without it,
 * positional `(error, address, family)`. Node picks per call, so the hook has
 * to answer in whichever form was asked for.
 */
interface LookupEntry {
  readonly address: string;
  readonly family: number;
}
type LookupCallback = (
  error: NodeJS.ErrnoException | null,
  addressOrEntries: string | LookupEntry[],
  family?: number,
) => void;

export interface PinnedFetchOptions {
  /** The policy whose approved addresses this fetch is allowed to reach. */
  readonly policy: UrlPolicy;
}

/**
 * Build a fetch bound to the URL policy's decisions.
 *
 * @throws {UnsupportedEnvironmentError} on a runtime without `node:http`.
 */
export async function createPinnedFetch(options: PinnedFetchOptions): Promise<FetchLike> {
  const [http, https, net] = await loadNodeModules();

  return async (input: string, init: RequestInit): Promise<Response> => {
    // Resolve and classify first; the address that survives is the only one the
    // socket is then permitted to use.
    const destination = await options.policy.assertAllowed(input);
    const url = destination.url;
    // An IP-literal target's address comes back exactly as the URL spelled it,
    // brackets included. `net.isIPv6('[::1]')` is false and Node's lookup hook
    // rejects it, so every IPv6-literal target failed as "could not reach this
    // domain" — the library blaming the target for its own formatting.
    const pinned = stripBrackets(destination.addresses[0]?.address);
    if (pinned === undefined) {
      throw new UnsupportedEnvironmentError(
        `the URL policy approved ${url.hostname} without returning an address to pin`,
      );
    }

    const transport = url.protocol === 'https:' ? https : http;
    const family = net.isIPv6(pinned) ? 6 : 4;

    return new Promise<Response>((resolve, reject) => {
      const request = transport.request(
        {
          protocol: url.protocol,
          hostname: url.hostname,
          port: url.port === '' ? undefined : Number(url.port),
          path: `${url.pathname}${url.search}`,
          method: init.method ?? 'GET',
          headers: toHeaderRecord(init.headers),
          // The socket may only go where the policy already looked.
          lookup: (_hostname: string, opts: LookupOptions, callback: LookupCallback): void => {
            if (opts.all === true) callback(null, [{ address: pinned, family }]);
            else callback(null, pinned, family);
          },
          // The certificate is still checked against the name, not the address.
          servername: url.protocol === 'https:' ? url.hostname : undefined,
        },
        (message) => {
          resolve(toWebResponse(message, url.toString()));
        },
      );

      request.on('error', reject);
      attachAbort(request, init.signal ?? null, reject);
      if (typeof init.body === 'string') request.write(init.body);
      request.end();
    });
  };
}

/* eslint-disable @typescript-eslint/consistent-type-imports -- naming a module's
   own shape requires `typeof import()`; there is no import form for it. */
type HttpModule = typeof import('node:http');
type HttpsModule = typeof import('node:https');
type NetModule = typeof import('node:net');
/* eslint-enable @typescript-eslint/consistent-type-imports */

async function loadNodeModules(): Promise<[HttpModule, HttpsModule, NetModule]> {
  try {
    return await Promise.all([import('node:http'), import('node:https'), import('node:net')]);
  } catch (error) {
    throw new UnsupportedEnvironmentError(
      'createPinnedFetch needs node:http. On a runtime without it, enforce egress policy outside the process.',
      { cause: error },
    );
  }
}

/** `[::1]` as written in a URL is `::1` as an address. */
function stripBrackets(address: string | undefined): string | undefined {
  if (address === undefined) return undefined;
  return address.startsWith('[') && address.endsWith(']') ? address.slice(1, -1) : address;
}

function toHeaderRecord(headers: RequestInit['headers']): Record<string, string> {
  if (headers === undefined) return {};
  if (headers instanceof Headers) return Object.fromEntries(headers.entries());
  if (Array.isArray(headers)) return Object.fromEntries(headers);
  return { ...headers };
}

function attachAbort(
  request: ClientRequest,
  signal: AbortSignal | null,
  reject: (reason: unknown) => void,
): void {
  if (signal === null) return;
  const abort = (): void => {
    request.destroy();
    const reason: unknown = signal.reason;
    if (reason instanceof Error) reject(reason);
    else {
      const error = new Error('aborted');
      error.name = 'AbortError';
      reject(error);
    }
  };
  if (signal.aborted) abort();
  else signal.addEventListener('abort', abort, { once: true });
}

/** Wrap Node's response as a web `Response`, so callers see one shape. */
function toWebResponse(message: IncomingMessage, url: string): Response {
  const headers = new Headers();
  for (const [name, value] of Object.entries(message.headers)) {
    if (value === undefined) continue;
    for (const single of Array.isArray(value) ? value : [value]) headers.append(name, single);
  }

  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      message.on('data', (chunk: Buffer) => {
        controller.enqueue(new Uint8Array(chunk));
      });
      message.on('end', () => {
        controller.close();
      });
      message.on('error', (error) => {
        controller.error(error);
      });
    },
    cancel() {
      message.destroy();
    },
  });

  // 204 and 304 must not carry a body, and `new Response` enforces that.
  const status = message.statusCode ?? 0;
  const withoutBody = status === 204 || status === 304 || status < 200;
  const response = new Response(withoutBody ? null : body, {
    status: status === 0 ? 502 : status,
    headers,
  });
  Object.defineProperty(response, 'url', { value: url });
  return response;
}
