/**
 * IP address parsing and classification for the outbound URL policy.
 *
 * A scanner that fetches whatever a target tells it to fetch is a
 * server-side-request-forgery primitive: point it at `169.254.169.254` and it
 * reads cloud credentials; point it at `127.0.0.1:6379` and it talks to Redis.
 * Nothing here is Honeyguide-specific, but it has to be exactly right, so it is
 * isolated in one small module with its own tests rather than smeared through
 * the fetch path.
 *
 * Note on obfuscated literals: the WHATWG URL parser already normalises
 * `http://0177.0.0.1/`, `http://2130706433/` and `http://[::ffff:7f00:1]/` to
 * their canonical forms before a hostname reaches us, so this module only has
 * to understand canonical notation. It still handles IPv4-mapped and
 * IPv4-translated IPv6 explicitly, because those carry a v4 address inside a v6
 * literal and must be classified by the address they actually reach.
 */

/** Why an address is not safe to connect to from a scanner. */
export type AddressClass =
  | 'public'
  | 'loopback'
  | 'private'
  | 'link-local'
  | 'cloud-metadata'
  | 'carrier-grade-nat'
  | 'multicast'
  | 'unspecified'
  | 'reserved'
  | 'documentation';

export interface ParsedAddress {
  readonly version: 4 | 6;
  /** Network byte order: 4 bytes for IPv4, 16 for IPv6. */
  readonly bytes: readonly number[];
}

/** Parse a canonical IPv4 dotted quad. Returns `null` for anything else. */
function parseIpv4(text: string): ParsedAddress | null {
  const parts = text.split('.');
  if (parts.length !== 4) return null;
  const bytes: number[] = [];
  for (const part of parts) {
    if (part.length === 0 || part.length > 3 || !/^\d+$/.test(part)) return null;
    const value = Number(part);
    if (value > 255) return null;
    bytes.push(value);
  }
  return { version: 4, bytes };
}

/**
 * Parse a canonical IPv6 literal, with or without surrounding brackets, including
 * the `::` compressed form and a trailing embedded IPv4 (`::ffff:127.0.0.1`).
 */
export function parseIpv6(rawText: string): ParsedAddress | null {
  const text = normaliseIpv6Text(rawText);
  if (text === null) return null;

  const doubleColon = text.indexOf('::');
  if (doubleColon !== -1 && text.includes('::', doubleColon + 1)) return null;

  const head = doubleColon === -1 ? text : text.slice(0, doubleColon);
  const tail = doubleColon === -1 ? '' : text.slice(doubleColon + 2);
  const headBytes = groupsToBytes(splitGroups(head));
  const tailBytes = groupsToBytes(splitGroups(tail));
  if (headBytes === null || tailBytes === null) return null;

  return assembleIpv6(headBytes, tailBytes, doubleColon !== -1);
}

function splitGroups(section: string): string[] {
  return section === '' ? [] : section.split(':');
}

/** `count` zero bytes, for the runs that `::` and the fixed prefixes stand for. */
function zeroBytes(count: number): number[] {
  return Array.from({ length: count }, () => 0);
}

/** Join the two halves, filling the `::` gap with zeroes when one is present. */
function assembleIpv6(
  headBytes: readonly number[],
  tailBytes: readonly number[],
  compressed: boolean,
): ParsedAddress | null {
  if (!compressed) {
    return headBytes.length === 16 ? { version: 6, bytes: [...headBytes] } : null;
  }
  const gap = 16 - headBytes.length - tailBytes.length;
  if (gap < 0) return null;
  return {
    version: 6,
    bytes: [...headBytes, ...zeroBytes(gap), ...tailBytes],
  };
}

/** Strip brackets and any zone id, and reject anything that is not v6-shaped. */
function normaliseIpv6Text(rawText: string): string | null {
  let text = rawText;
  if (text.startsWith('[') && text.endsWith(']')) text = text.slice(1, -1);
  const zoneIndex = text.indexOf('%');
  if (zoneIndex !== -1) text = text.slice(0, zoneIndex);
  return text.includes(':') ? text : null;
}

/**
 * Expand colon-separated hextets into bytes. A trailing group containing dots
 * is an embedded IPv4 address (`::ffff:127.0.0.1`) and contributes four bytes.
 */
function groupsToBytes(groups: readonly string[]): number[] | null {
  const bytes: number[] = [];
  for (const [index, group] of groups.entries()) {
    if (index === groups.length - 1 && group.includes('.')) {
      const embedded = parseIpv4(group);
      if (embedded === null) return null;
      bytes.push(...embedded.bytes);
      continue;
    }
    if (!/^[0-9a-fA-F]{1,4}$/.test(group)) return null;
    const value = Number.parseInt(group, 16);
    bytes.push((value >> 8) & 0xff, value & 0xff);
  }
  return bytes;
}

/** Parse either family. Returns `null` when `text` is a domain name. */
function parseAddress(text: string): ParsedAddress | null {
  return parseIpv4(text) ?? parseIpv6(text);
}

/** True when the hostname is an IP literal rather than a domain name. */
export function isIpLiteral(hostname: string): boolean {
  return parseAddress(hostname) !== null;
}

/**
 * A CIDR block and what it means. Written as a table rather than a chain of
 * conditions so it can be read against RFC 6890 and RFC 5156 line by line.
 * Order matters: the most specific block wins, so 169.254.169.254/32 is listed
 * before the 169.254/16 it sits inside.
 */
interface AddressRange {
  readonly prefix: readonly number[];
  readonly bits: number;
  readonly addressClass: AddressClass;
}

const IPV4_RANGES: readonly AddressRange[] = [
  { prefix: [169, 254, 169, 254], bits: 32, addressClass: 'cloud-metadata' },
  { prefix: [0, 0, 0, 0], bits: 8, addressClass: 'unspecified' },
  { prefix: [10, 0, 0, 0], bits: 8, addressClass: 'private' },
  { prefix: [100, 64, 0, 0], bits: 10, addressClass: 'carrier-grade-nat' },
  { prefix: [127, 0, 0, 0], bits: 8, addressClass: 'loopback' },
  { prefix: [169, 254, 0, 0], bits: 16, addressClass: 'link-local' },
  { prefix: [172, 16, 0, 0], bits: 12, addressClass: 'private' },
  { prefix: [192, 0, 0, 0], bits: 24, addressClass: 'reserved' },
  { prefix: [192, 0, 2, 0], bits: 24, addressClass: 'documentation' },
  { prefix: [192, 168, 0, 0], bits: 16, addressClass: 'private' },
  { prefix: [198, 18, 0, 0], bits: 15, addressClass: 'reserved' },
  { prefix: [198, 51, 100, 0], bits: 24, addressClass: 'documentation' },
  { prefix: [203, 0, 113, 0], bits: 24, addressClass: 'documentation' },
  { prefix: [224, 0, 0, 0], bits: 4, addressClass: 'multicast' },
  { prefix: [240, 0, 0, 0], bits: 4, addressClass: 'reserved' },
];

const IPV6_RANGES: readonly AddressRange[] = [
  { prefix: zeroBytes(16), bits: 128, addressClass: 'unspecified' },
  { prefix: [...zeroBytes(15), 1], bits: 128, addressClass: 'loopback' },
  { prefix: [0x01, 0x00, 0, 0, 0, 0, 0, 0], bits: 64, addressClass: 'reserved' },
  // IETF protocol assignments (RFC 2928), with Teredo in 2001::/32.
  { prefix: [0x20, 0x01, 0x00, 0x00], bits: 23, addressClass: 'reserved' },
  { prefix: [0x20, 0x01, 0x0d, 0xb8], bits: 32, addressClass: 'documentation' },
  { prefix: [0x3f, 0xff, 0x00], bits: 20, addressClass: 'documentation' },
  // 6to4: the second and third 16-bit groups are an embedded IPv4 address.
  // Classified below, by what it actually reaches, not matched here.
  { prefix: [0xfc, 0x00], bits: 7, addressClass: 'private' },
  { prefix: [0xfe, 0x80], bits: 10, addressClass: 'link-local' },
  // Site-local, deprecated by RFC 3879 but still deployed. Not globally
  // routable, which is the only question this classifier answers.
  { prefix: [0xfe, 0xc0], bits: 10, addressClass: 'private' },
  { prefix: [0xff, 0x00], bits: 8, addressClass: 'multicast' },
];

/**
 * IANA assigns global unicast addresses from 2000::/3 only. An address outside
 * it is not on the public internet, whatever block it is in. That covers the
 * local-use NAT64 prefix 64:ff9b:1::/48 and the IPv4-translated form
 * `::ffff:0:a.b.c.d`, which reach an IPv4 address on a network that translates.
 */
const GLOBAL_UNICAST: AddressRange = { prefix: [0x20], bits: 3, addressClass: 'public' };

/** Does `bytes` fall inside the given prefix? */
function matchesPrefix(bytes: readonly number[], range: AddressRange): boolean {
  const wholeBytes = Math.floor(range.bits / 8);
  for (let index = 0; index < wholeBytes; index += 1) {
    if ((bytes[index] ?? 0) !== (range.prefix[index] ?? 0)) return false;
  }
  const remainingBits = range.bits % 8;
  if (remainingBits === 0) return true;
  const mask = 0xff << (8 - remainingBits);
  return ((bytes[wholeBytes] ?? 0) & mask) === ((range.prefix[wholeBytes] ?? 0) & mask);
}

function classifyIpv4(bytes: readonly number[]): AddressClass {
  const match = IPV4_RANGES.find((range) => matchesPrefix(bytes, range));
  return match?.addressClass ?? 'public';
}

/** The trailing four bytes of an IPv6 address, read as an IPv4 address. */
function embeddedIpv4(bytes: readonly number[]): readonly number[] {
  return bytes.slice(12, 16);
}

/**
 * The three IPv6 forms that carry an IPv4 address inside them.
 *
 * `::ffff:0:0/96` is IPv4-mapped, `64:ff9b::/96` is NAT64, and `::/96` is the
 * deprecated IPv4-compatible form. All three are written with the v4 address
 * visible — `[::127.0.0.1]` — and the WHATWG URL parser rewrites that to
 * `[::7f00:1]`, so only the byte pattern is left to recognise. Leaving the
 * compatible form out classified `::127.0.0.1` as public.
 */
const IPV4_MAPPED: AddressRange = {
  prefix: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff],
  bits: 96,
  addressClass: 'public',
};
const IPV4_TRANSLATED: AddressRange = {
  prefix: [0x00, 0x64, 0xff, 0x9b, 0, 0, 0, 0, 0, 0, 0, 0],
  bits: 96,
  addressClass: 'public',
};
const IPV4_COMPATIBLE: AddressRange = {
  prefix: zeroBytes(12),
  bits: 96,
  addressClass: 'public',
};

/** 2002::/16 (6to4) carries its IPv4 address in bytes 2-5, not bytes 12-15. */
const SIX_TO_FOUR: AddressRange = {
  prefix: [0x20, 0x02],
  bits: 16,
  addressClass: 'public',
};

const V4_IN_V6 = [IPV4_MAPPED, IPV4_TRANSLATED, IPV4_COMPATIBLE];

/**
 * `::` and `::1` in full, which are addresses in their own right.
 *
 * The exception has to be stated on the WHOLE address, not on the four
 * trailing bytes. Testing the embedded bytes for `0.0.0.0`/`0.0.0.1` also
 * excused `::ffff:0.0.0.0` and `64:ff9b::0.0.0.1` from v4 classification —
 * they then matched no v6 range and fell through to `public`, so the standard
 * `0.0.0.0` loopback bypass worked through its mapped form while the bare form
 * was correctly refused.
 */
const UNSPECIFIED_OR_LOOPBACK: readonly (readonly number[])[] = [
  zeroBytes(16),
  [...zeroBytes(15), 1],
];

function isWholeAddress(bytes: readonly number[], candidate: readonly number[]): boolean {
  return bytes.length === candidate.length && bytes.every((byte, at) => byte === candidate[at]);
}

function classifyIpv6(bytes: readonly number[]): AddressClass {
  if (UNSPECIFIED_OR_LOOPBACK.some((special) => isWholeAddress(bytes, special))) {
    const match = IPV6_RANGES.find((range) => matchesPrefix(bytes, range));
    return match?.addressClass ?? 'public';
  }

  // An address that reaches an IPv4 destination is classified by that
  // destination, not by the v6 wrapper around it.
  if (matchesPrefix(bytes, SIX_TO_FOUR)) return classifyIpv4(bytes.slice(2, 6));
  if (V4_IN_V6.some((range) => matchesPrefix(bytes, range))) {
    return classifyIpv4(embeddedIpv4(bytes));
  }
  const match = IPV6_RANGES.find((range) => matchesPrefix(bytes, range));
  if (match !== undefined) return match.addressClass;
  return matchesPrefix(bytes, GLOBAL_UNICAST) ? 'public' : 'reserved';
}

/** Classify a parsed address. */
function classifyAddress(address: ParsedAddress): AddressClass {
  return address.version === 4 ? classifyIpv4(address.bytes) : classifyIpv6(address.bytes);
}

/**
 * Classify an address given as text. Returns `null` when the text is not an IP
 * literal at all, which callers treat as "this is a hostname, resolve it".
 */
export function classifyAddressText(text: string): AddressClass | null {
  const parsed = parseAddress(text);
  return parsed === null ? null : classifyAddress(parsed);
}

/** `[::1]` as written in a URL is `::1` as an address. */
export function stripBrackets(address: string): string {
  return address.startsWith('[') && address.endsWith(']') ? address.slice(1, -1) : address;
}
