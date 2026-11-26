/**
 * Each special IPv4 range, in each IPv6 form that can carry it.
 *
 * An IPv4 address can be written inside an IPv6 literal in four ways, and a scanned site can
 * redirect the scanner to each of them. The exception for `::` and `::1` applies to the full
 * address: `::ffff:0.0.0.0` must get the IPv4 classification, or the localhost bypass works through
 * the mapped form.
 *
 * The property: a wrapped address gets the class of the address that it reaches.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import { UrlRefusedError } from '../../src/errors.js';
import { classifyAddressText } from '../../src/net/ip.js';
import { UrlPolicy } from '../../src/net/url-policy.js';
import { stubResolver } from '../support/net.js';

/** One representative of every IPv4 range the classifier knows, and some public ones. */
const IPV4_REPRESENTATIVES: readonly string[] = [
  '0.0.0.0', // unspecified
  '0.0.0.1', // unspecified (0.0.0.0/8)
  '0.1.2.3', // unspecified (0.0.0.0/8)
  '10.0.0.1', // private
  '100.100.1.1', // carrier-grade NAT
  '127.0.0.1', // loopback
  '127.1.2.3', // loopback
  '169.254.169.254', // cloud metadata
  '169.254.1.1', // link-local
  '172.16.0.1', // private
  '192.0.0.1', // reserved
  '192.0.2.1', // documentation
  '192.168.1.1', // private
  '198.18.0.1', // reserved
  '198.51.100.1', // documentation
  '203.0.113.1', // documentation
  '224.0.0.1', // multicast
  '239.1.1.1', // multicast
  '240.0.0.1', // reserved
  '255.255.255.255', // reserved
  '8.8.8.8', // public
  '1.1.1.1', // public
  '93.184.216.34', // public
];

/** How an IPv4 address can be smuggled inside an IPv6 literal. */
interface Wrapping {
  readonly what: string;
  readonly write: (parts: readonly number[]) => string;
  /**
   * The addresses that are not an embedded IPv4 in this form, because the full literal has another
   * meaning. Only the compatible form has them: `::` is the unspecified address and `::1` is
   * loopback.
   */
  readonly notEmbedded: Readonly<Record<string, string>>;
}

const WRAPPINGS: readonly Wrapping[] = [
  {
    what: 'IPv4-mapped ::ffff:a.b.c.d',
    write: (parts) => `::ffff:${parts.join('.')}`,
    notEmbedded: {},
  },
  {
    what: 'NAT64 64:ff9b::a.b.c.d',
    write: (parts) => `64:ff9b::${parts.join('.')}`,
    notEmbedded: {},
  },
  {
    what: 'IPv4-compatible ::a.b.c.d',
    write: (parts) => `::${parts.join('.')}`,
    notEmbedded: { '0.0.0.0': 'unspecified', '0.0.0.1': 'loopback' },
  },
  {
    what: '6to4 2002:wxyz::',
    write: (parts) =>
      `2002:${((parts[0] ?? 0) * 256 + (parts[1] ?? 0)).toString(16)}:${((parts[2] ?? 0) * 256 + (parts[3] ?? 0)).toString(16)}::`,
    notEmbedded: {},
  },
];

describe('property: an IPv4 address classifies the same however it is wrapped', () => {
  for (const wrapping of WRAPPINGS) {
    it(wrapping.what, () => {
      const wrong: string[] = [];
      for (const address of IPV4_REPRESENTATIVES) {
        const parts = address.split('.').map(Number);
        const wrapped = wrapping.write(parts);
        const expected = wrapping.notEmbedded[address] ?? classifyAddressText(address);
        const actual = classifyAddressText(wrapped);
        if (actual !== expected) {
          wrong.push(`${wrapped} is ${String(actual)}, but ${address} is ${String(expected)}`);
        }
      }
      assert.deepEqual(
        wrong,
        [],
        `${wrapping.what} disagrees with the address it reaches:\n  ${wrong.join('\n  ')}`,
      );
    });
  }

  it('refuses every wrapping of every address it would refuse bare', async () => {
    // Classification is internal; the gate is what matters. Anything not
    // globally routable must be refused however it is spelled. `::` and `::1`
    // need no exception here: both are refused too.
    const policy = new UrlPolicy({ resolve: stubResolver({}) });
    const candidates: string[] = [];

    for (const address of IPV4_REPRESENTATIVES) {
      const bareClass = classifyAddressText(address);
      if (bareClass === 'public') continue;
      const parts = address.split('.').map(Number);
      for (const wrapping of WRAPPINGS) {
        candidates.push(`http://[${wrapping.write(parts)}]/`);
      }
    }
    assert.ok(candidates.length > 50, `only ${candidates.length} candidates built`);

    // Only a refusal for the address meets the requirement. Each other outcome,
    // a crash in the policy included, goes in the list.
    const allowed: string[] = [];
    for (const url of candidates) {
      try {
        await policy.assertAllowed(url);
        allowed.push(url);
      } catch (error) {
        if (error instanceof UrlRefusedError && error.reason === 'non-public-address') continue;
        allowed.push(`${url} (${String(error)})`);
      }
    }
    assert.deepEqual(
      allowed,
      [],
      `the policy did not refuse addresses that it refuses bare:\n  ${allowed.join('\n  ')}`,
    );
  });

  it('still allows genuinely public addresses, wrapped or not', () => {
    // A classifier that refuses everything would pass the property above.
    for (const address of ['8.8.8.8', '1.1.1.1', '93.184.216.34']) {
      const parts = address.split('.').map(Number);
      assert.equal(classifyAddressText(address), 'public', address);
      for (const wrapping of WRAPPINGS) {
        assert.equal(classifyAddressText(wrapping.write(parts)), 'public', wrapping.write(parts));
      }
    }
    for (const address of ['2001:4860:4860::8888', '2606:4700:4700::1111']) {
      assert.equal(classifyAddressText(address), 'public', address);
    }
  });
});
