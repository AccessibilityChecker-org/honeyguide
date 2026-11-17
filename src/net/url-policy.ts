/**
 * The outbound URL policy decides whether Honeyguide can connect to a destination. Each request and
 * each redirect hop goes through `assertAllowed`. One disallowed address in the DNS answer of a
 * hostname refuses the hostname.
 *
 * The policy alone does not close DNS rebinding: the DNS answer can change before the connection.
 * The pinned fetch closes that gap on Node. See SECURITY.md.
 */

import { UnsupportedEnvironmentError, UrlRefusedError, errorMessage } from '../errors.js';
import type { AddressClass } from './ip.js';
import { classifyAddressText, stripBrackets } from './ip.js';

export type DnsResolver = (hostname: string) => Promise<readonly string[]>;

export interface UrlPolicyOptions {
  /** Permit addresses that are not globally routable. Never set it for a URL from another party. */
  readonly allowPrivateAddresses?: boolean;
  /** When set, the scanner can contact only these hosts. `.example.com` also matches subdomains. */
  readonly allowedHosts?: readonly string[];
  readonly resolve?: DnsResolver;
  /** Refuse to run without DNS resolution, when no address check is possible. Default true. */
  readonly requireDns?: boolean;
}

export interface ResolvedAddress {
  readonly address: string;
  readonly addressClass: AddressClass;
}

export interface AllowedDestination {
  readonly url: URL;
  /** Empty only when no resolver exists and `requireDns` is false. The pinned fetch refuses that case. */
  readonly addresses: readonly ResolvedAddress[];
}

const ALLOWED_PROTOCOLS: ReadonlySet<string> = new Set(['http:', 'https:']);

/**
 * The hostnames that the scanner never contacts, also without DNS. A name can end with the dot
 * of the DNS root: `localhost.` is `localhost`.
 */
const DENIED_HOSTNAMES = /(^|\.)(?:localhost|local|internal|home\.arpa)\.?$/i;

let cachedNodeResolver: DnsResolver | null | undefined;

/** The default resolver, from `node:dns`, loaded on first use: a runtime without it fails once. */
async function nodeResolver(): Promise<DnsResolver | null> {
  if (cachedNodeResolver !== undefined) return cachedNodeResolver;
  try {
    const dns = await import('node:dns/promises');
    cachedNodeResolver = async (hostname: string): Promise<readonly string[]> => {
      const answers = await dns.lookup(hostname, { all: true, order: 'verbatim' });
      return answers.map((answer) => answer.address);
    };
  } catch {
    cachedNodeResolver = null;
  }
  return cachedNodeResolver;
}

/** "an unspecified address", not "a unspecified address". */
function article(word: string): string {
  return /^[aeiou]/i.test(word) ? 'an' : 'a';
}

/** The refusal reasons that mean "the name gave no address". The policy still refuses. */
export const NO_ADDRESS_REASONS: ReadonlySet<string> = new Set(['dns-failure', 'dns-empty']);

export class UrlPolicy {
  private readonly allowPrivateAddresses: boolean;
  private readonly allowedHosts: readonly string[] | null;
  private readonly customResolver: DnsResolver | null;
  private readonly requireDns: boolean;
  /** One lookup for each hostname in a policy instance, so a scan uses one answer. */
  private readonly resolutionCache = new Map<string, Promise<readonly ResolvedAddress[]>>();

  constructor(options: UrlPolicyOptions = {}) {
    this.allowPrivateAddresses = options.allowPrivateAddresses ?? false;
    this.allowedHosts = options.allowedHosts === undefined ? null : [...options.allowedHosts];
    this.customResolver = options.resolve ?? null;
    this.requireDns = options.requireDns ?? true;
  }

  /**
   * Throw unless the scanner can contact this destination.
   *
   * @throws {UrlRefusedError} with a stable `reason` slug.
   */
  async assertAllowed(target: URL | string): Promise<AllowedDestination> {
    const url = this.parse(target);
    this.assertProtocol(url);
    this.assertNoCredentials(url);
    this.assertHostnameAllowed(url);

    const literalClass = classifyAddressText(stripBrackets(url.hostname));
    if (literalClass !== null) {
      this.assertAddressClass(literalClass, url.hostname, url);
      return { url, addresses: [{ address: url.hostname, addressClass: literalClass }] };
    }

    const addresses = await this.resolveHost(url);
    for (const entry of addresses) {
      this.assertAddressClass(entry.addressClass, entry.address, url);
    }
    return { url, addresses };
  }

  /** The form that does not throw, for callers that report a refusal. */
  async check(target: URL | string): Promise<AllowedDestination | UrlRefusedError> {
    try {
      return await this.assertAllowed(target);
    } catch (error) {
      if (error instanceof UrlRefusedError) return error;
      throw error;
    }
  }

  private parse(target: URL | string): URL {
    if (target instanceof URL) return target;
    try {
      return new URL(target);
    } catch {
      throw new UrlRefusedError('unparseable', `not a valid absolute URL: ${truncate(target)}`, {
        details: { target: truncate(target) },
      });
    }
  }

  private assertProtocol(url: URL): void {
    if (!ALLOWED_PROTOCOLS.has(url.protocol)) {
      throw new UrlRefusedError(
        'disallowed-scheme',
        `refusing to fetch ${url.protocol}// : only http and https are allowed`,
        { details: { protocol: url.protocol } },
      );
    }
  }

  private assertNoCredentials(url: URL): void {
    if (url.username !== '' || url.password !== '') {
      throw new UrlRefusedError(
        'credentials-in-url',
        'refusing to fetch a URL carrying credentials in its authority',
        { details: { host: url.host } },
      );
    }
  }

  private assertHostnameAllowed(url: URL): void {
    const hostname = url.hostname.toLowerCase();
    if (hostname === '') {
      throw new UrlRefusedError('empty-host', 'refusing to fetch a URL with no hostname');
    }
    if (!this.allowPrivateAddresses && DENIED_HOSTNAMES.test(hostname)) {
      throw new UrlRefusedError(
        'local-hostname',
        `refusing to fetch ${hostname}: names in this namespace resolve inside the host or its network`,
        { details: { hostname } },
      );
    }
    if (this.allowedHosts !== null && !matchesAllowlist(hostname, this.allowedHosts)) {
      throw new UrlRefusedError(
        'not-in-allowlist',
        `refusing to fetch ${hostname}: not in the configured host allowlist`,
        { details: { hostname } },
      );
    }
  }

  private assertAddressClass(addressClass: AddressClass, address: string, url: URL): void {
    if (addressClass === 'public' || this.allowPrivateAddresses) return;
    throw new UrlRefusedError(
      'non-public-address',
      `refusing to fetch ${url.hostname}: it resolves to ${address}, ` +
        `which is ${article(addressClass)} ${addressClass} address`,
      { details: { hostname: url.hostname, address, addressClass } },
    );
  }

  private async resolveHost(url: URL): Promise<readonly ResolvedAddress[]> {
    const hostname = url.hostname.toLowerCase();
    const cached = this.resolutionCache.get(hostname);
    if (cached !== undefined) return cached;

    const pending = this.performResolution(hostname);
    this.resolutionCache.set(hostname, pending);
    // A failed lookup must not be cached as a success for later hops.
    pending.catch(() => this.resolutionCache.delete(hostname));
    return pending;
  }

  private async performResolution(hostname: string): Promise<readonly ResolvedAddress[]> {
    const resolver = this.customResolver ?? (await nodeResolver());
    if (resolver === null) {
      if (this.requireDns) {
        throw new UnsupportedEnvironmentError(
          'this runtime has no node:dns, so outbound addresses cannot be checked. ' +
            'Pass a resolver as urlPolicy.resolve, or set urlPolicy.requireDns to false ' +
            'if an egress firewall enforces the same policy.',
        );
      }
      return [];
    }

    let answers: readonly string[];
    try {
      answers = await resolver(hostname);
    } catch (error) {
      throw new UrlRefusedError(
        'dns-failure',
        `could not resolve ${hostname}: ${errorMessage(error)}`,
        { details: { hostname }, cause: error },
      );
    }
    if (answers.length === 0) {
      throw new UrlRefusedError('dns-empty', `${hostname} resolved to no addresses`, {
        details: { hostname },
      });
    }
    return answers.map((address) => ({
      address,
      addressClass: classifyAddressText(stripBrackets(address)) ?? 'reserved',
    }));
  }
}

function matchesAllowlist(hostname: string, allowlist: readonly string[]): boolean {
  return allowlist.some((entry) => {
    const normalised = entry.toLowerCase().trim();
    if (normalised === '') return false;
    if (normalised.startsWith('.')) {
      return hostname === normalised.slice(1) || hostname.endsWith(normalised);
    }
    return hostname === normalised;
  });
}

function truncate(value: string): string {
  return value.length > 120 ? `${value.slice(0, 120)}…` : value;
}
