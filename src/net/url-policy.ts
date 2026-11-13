/**
 * The outbound URL policy: the single place that decides whether Honeyguide is
 * allowed to connect to a destination.
 *
 * Every outbound request goes through `assertAllowed`, including each hop of a
 * redirect chain, because the interesting attack is not "someone scanned a bad
 * URL" but "a public site redirected the scanner to 169.254.169.254". Automatic
 * redirect following is therefore switched off in the HTTP client and each hop
 * is revalidated here.
 *
 * WHAT THIS CLOSES
 *   - direct requests to loopback, private, link-local, CGNAT, multicast and
 *     cloud-metadata addresses, in IPv4, IPv6 and IPv4-mapped IPv6 form
 *   - the same, reached through any number of redirect hops
 *   - a hostname whose DNS answer set contains *any* disallowed address (a
 *     split-answer rebinding record is refused, not sampled)
 *   - non-HTTP schemes, and credentials smuggled into the URL
 *
 * WHAT IT DOES NOT CLOSE
 *   A hostname's DNS answer can change between our lookup and the connection
 *   the runtime's own resolver makes a moment later. Closing that requires
 *   pinning the validated address at connect time, which no portable `fetch`
 *   API exposes. Two supported ways to close it: run the scanner behind an
 *   egress firewall that denies internal ranges, or pass your own `fetch` with
 *   a dispatcher that pins the resolved address. This is stated plainly in
 *   SECURITY.md rather than left for a reader to discover.
 */

import { UnsupportedEnvironmentError, UrlRefusedError, errorMessage } from '../errors.js';
import type { AddressClass } from './ip.js';
import { classifyAddressText } from './ip.js';

/** Resolves a hostname to its addresses. Injectable so the policy is testable. */
export type DnsResolver = (hostname: string) => Promise<readonly string[]>;

export interface UrlPolicyOptions {
  /**
   * Permit addresses that are not globally routable. Off by default. Turn it on
   * only to scan a host you control on a private network, and never in a
   * service that accepts a URL from someone else.
   */
  readonly allowPrivateAddresses?: boolean;
  /**
   * When set, only these hosts may be contacted. An entry beginning with a dot
   * (`.example.com`) also matches subdomains. This is the control to use when
   * embedding the scanner in a multi-tenant service.
   */
  readonly allowedHosts?: readonly string[];
  /** Override DNS resolution. Defaults to `node:dns`. */
  readonly resolve?: DnsResolver;
  /**
   * Refuse to run when DNS resolution is unavailable, rather than connecting
   * without address checks. Default true: a security control that silently
   * turns itself off is worse than no control at all.
   */
  readonly requireDns?: boolean;
}

export interface ResolvedAddress {
  readonly address: string;
  readonly addressClass: AddressClass;
}

export interface AllowedDestination {
  readonly url: URL;
  /** Empty when the host is an IP literal that was classified directly. */
  readonly addresses: readonly ResolvedAddress[];
}

const ALLOWED_PROTOCOLS: ReadonlySet<string> = new Set(['http:', 'https:']);

/** Hostnames that must never be contacted even if DNS is bypassed. */
const DENIED_HOSTNAMES = /(^|\.)localhost$|(^|\.)local$|(^|\.)internal$|(^|\.)home\.arpa$/i;

let cachedNodeResolver: DnsResolver | null | undefined;

/**
 * The default resolver, backed by `node:dns`. Resolved lazily and cached, so a
 * runtime without `node:dns` fails once with a clear message instead of on
 * every request.
 */
async function nodeResolver(): Promise<DnsResolver | null> {
  if (cachedNodeResolver !== undefined) return cachedNodeResolver;
  try {
    const dns = await import('node:dns/promises');
    cachedNodeResolver = async (hostname: string): Promise<readonly string[]> => {
      // `order` replaces `verbatim` only from Node 20.13, and Honeyguide supports Node 18.
      // oxlint-disable-next-line typescript/no-deprecated
      const answers = await dns.lookup(hostname, { all: true, verbatim: true });
      return answers.map((answer) => answer.address);
    };
  } catch {
    cachedNodeResolver = null;
  }
  return cachedNodeResolver;
}

/** Reset the memoised resolver. Tests only. */
export function resetResolverCache(): void {
  cachedNodeResolver = undefined;
}

/** "an unspecified address", not "a unspecified address". */
function article(word: string): string {
  return /^[aeiou]/i.test(word) ? 'an' : 'a';
}

/**
 * The refusal reasons that mean "the name gave no address". The policy still
 * refuses the request, so no connection starts without a checked address.
 */
export const NO_ADDRESS_REASONS: ReadonlySet<string> = new Set(['dns-failure', 'dns-empty']);

export class UrlPolicy {
  private readonly allowPrivateAddresses: boolean;
  private readonly allowedHosts: readonly string[] | null;
  private readonly customResolver: DnsResolver | null;
  private readonly requireDns: boolean;
  /** One lookup per hostname per policy instance, so a scan is consistent with itself. */
  private readonly resolutionCache = new Map<string, Promise<readonly ResolvedAddress[]>>();

  constructor(options: UrlPolicyOptions = {}) {
    this.allowPrivateAddresses = options.allowPrivateAddresses ?? false;
    this.allowedHosts = options.allowedHosts === undefined ? null : [...options.allowedHosts];
    this.customResolver = options.resolve ?? null;
    this.requireDns = options.requireDns ?? true;
  }

  /**
   * Throw unless this destination may be contacted.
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

  /** Non-throwing form, for callers that fold a refusal into a report. */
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

function stripBrackets(hostname: string): string {
  return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
}

function truncate(value: string): string {
  return value.length > 120 ? `${value.slice(0, 120)}…` : value;
}
