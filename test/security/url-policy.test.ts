/**
 * The outbound URL policy.
 *
 * Each case here is a server-side-request-forgery route a naive fetch would
 * take: a literal internal address, an internal address reached through a
 * redirect, a DNS answer set containing one, or an IPv4 address smuggled
 * inside an IPv6 literal.
 */

import assert from 'node:assert/strict';
import { getDefaultResultOrder, setDefaultResultOrder } from 'node:dns';
import { lookup } from 'node:dns/promises';
import { afterEach, describe, it, vi } from 'vitest';

import {
  TargetUnreachableError,
  UrlRefusedError,
  UnsupportedEnvironmentError,
} from '../../src/errors.js';
import { UrlPolicy } from '../../src/net/url-policy.js';
import { classifyAddressText, parseIpv6 } from '../../src/net/ip.js';
import { GOOD_ROUTES } from '../support/fixtures.js';
import { fetchWith, stubResolver } from '../support/net.js';
import { routedFetch } from '../support/readiness.js';

const publicResolver = stubResolver({ 'example.com': ['93.184.216.34'] });

async function refusalReason(policy: UrlPolicy, url: string): Promise<string> {
  const result = await policy.check(url);
  assert.ok(result instanceof UrlRefusedError, `expected ${url} to be refused, it was allowed`);
  return result.reason;
}

describe('URL policy: address classification', () => {
  const cases: [string, string][] = [
    ['loopback IPv4', 'http://127.0.0.1/'],
    ['loopback IPv4, non-standard octet', 'http://127.99.1.5/'],
    ['private 10/8', 'http://10.0.0.7/'],
    ['private 172.16/12', 'http://172.20.10.1/'],
    ['private 192.168/16', 'http://192.168.1.1/'],
    ['link-local', 'http://169.254.10.10/'],
    ['cloud metadata', 'http://169.254.169.254/latest/meta-data/'],
    ['carrier-grade NAT', 'http://100.100.1.1/'],
    ['unspecified', 'http://0.0.0.0/'],
    ['multicast', 'http://239.1.1.1/'],
    ['reserved', 'http://255.255.255.255/'],
    ['IPv6 loopback', 'http://[::1]/'],
    ['IPv6 unique-local', 'http://[fd00::1]/'],
    ['IPv6 link-local', 'http://[fe80::1]/'],
    ['AWS IMDSv6', 'http://[fd00:ec2::254]/'],
    ['IPv4-mapped loopback', 'http://[::ffff:127.0.0.1]/'],
    ['IPv4-mapped metadata', 'http://[::ffff:169.254.169.254]/'],
    ['NAT64-translated loopback', 'http://[64:ff9b::127.0.0.1]/'],
    // The WHATWG parser writes `[::127.0.0.1]` as `[::7f00:1]`, so only the byte pattern identifies
    // the form. The embedded loopback must not get the class of a public address.
    ['IPv4-compatible loopback', 'http://[::127.0.0.1]/'],
    ['IPv4-compatible metadata', 'http://[::169.254.169.254]/'],
    ['6to4 loopback', 'http://[2002:7f00:1::]/'],
    ['6to4 metadata', 'http://[2002:a9fe:a9fe::]/'],
    ['IPv6 site-local', 'http://[fec0::1]/'],
    ['local-use NAT64 metadata', 'http://[64:ff9b:1::a9fe:a9fe]/'],
    ['IPv4-translated loopback', 'http://[::ffff:0:127.0.0.1]/'],
    ['an address below global unicast', 'http://[1fff::1]/'],
    ['an address above global unicast', 'http://[4000::1]/'],
    ['Teredo', 'http://[2001::1]/'],
    ['an IETF protocol assignment', 'http://[2001:1ff::1]/'],
    ['IPv6 documentation in 3fff::/20', 'http://[3fff:fff::1]/'],
  ];

  for (const [name, url] of cases) {
    it(`refuses ${name}`, async () => {
      const policy = new UrlPolicy({ resolve: publicResolver });
      assert.equal(await refusalReason(policy, url), 'non-public-address');
    });
  }

  it('allows a public address', async () => {
    const policy = new UrlPolicy({ resolve: publicResolver });
    const allowed = await policy.assertAllowed('https://example.com/page');
    assert.equal(allowed.url.hostname, 'example.com');
    assert.equal(allowed.addresses[0]?.addressClass, 'public');
  });

  it('keeps genuinely public IPv6 addresses reachable', () => {
    // Widening the v6 table must not start refusing the real internet.
    assert.equal(classifyAddressText('2001:4860:4860::8888'), 'public');
    assert.equal(classifyAddressText('2606:4700:4700::1111'), 'public');
    // 6to4 wrapping a public v4 address is still public.
    assert.equal(classifyAddressText('2002:808:808::'), 'public');
    // The first and the last global unicast address, and the address after each reserved block.
    assert.equal(classifyAddressText('2000::'), 'public');
    assert.equal(classifyAddressText('3fff:ffff:ffff:ffff:ffff:ffff:ffff:ffff'), 'public');
    assert.equal(classifyAddressText('2001:200::1'), 'public');
    assert.equal(classifyAddressText('3fff:1000::1'), 'public');
  });

  it('classifies an IPv4-mapped IPv6 by the address it actually reaches', () => {
    assert.equal(classifyAddressText('::ffff:10.0.0.1'), 'private');
    assert.equal(classifyAddressText('::ffff:8.8.8.8'), 'public');
    // The other two forms that carry a v4 address, and site-local.
    assert.equal(classifyAddressText('::10.0.0.1'), 'private');
    assert.equal(classifyAddressText('2002:a00:1::'), 'private');
    assert.equal(classifyAddressText('fec0::1'), 'private');
    // `::` and `::1` are their own classes, not an embedded 0.0.0.0 or 0.0.0.1.
    assert.equal(classifyAddressText('::'), 'unspecified');
    assert.equal(classifyAddressText('::1'), 'loopback');
    assert.notEqual(parseIpv6('::ffff:127.0.0.1'), null);
  });
});

describe('URL policy: DNS answers', () => {
  it('refuses a hostname whose answer set contains any internal address', async () => {
    // The split-answer rebinding trick: one public address to pass a spot check,
    // one internal address for the connection to actually use.
    const policy = new UrlPolicy({
      resolve: stubResolver({ 'rebind.example': ['93.184.216.34', '127.0.0.1'] }),
    });
    assert.equal(await refusalReason(policy, 'https://rebind.example/'), 'non-public-address');
  });

  it('refuses a hostname that does not resolve', async () => {
    const policy = new UrlPolicy({ resolve: stubResolver({ 'nx.example': [] }) });
    assert.equal(await refusalReason(policy, 'https://nx.example/'), 'dns-failure');
  });

  it('refuses a hostname that resolves to no address', async () => {
    const policy = new UrlPolicy({ resolve: async () => [] });
    assert.equal(await refusalReason(policy, 'https://empty.example/'), 'dns-empty');
  });

  it('resolves each hostname once per policy instance', async () => {
    let lookups = 0;
    const policy = new UrlPolicy({
      resolve: async () => {
        lookups += 1;
        return ['93.184.216.34'];
      },
    });
    await policy.assertAllowed('https://example.com/a');
    await policy.assertAllowed('https://example.com/b');
    assert.equal(lookups, 1);
  });

  it('does not cache a failed lookup as a success', async () => {
    let attempt = 0;
    const policy = new UrlPolicy({
      resolve: async () => {
        attempt += 1;
        if (attempt === 1) throw new Error('SERVFAIL');
        return ['93.184.216.34'];
      },
    });
    assert.equal(await refusalReason(policy, 'https://flaky.example/'), 'dns-failure');
    const second = await policy.check('https://flaky.example/');
    assert.ok(!(second instanceof UrlRefusedError));
  });

  it('checks every address the system resolver returns, in the resolver order', async () => {
    // The pinned connection tries the approved addresses in this order, so the
    // default resolver must keep all of them and must not sort them. A process
    // default of `ipv4first` must not change the order either.
    const previousOrder = getDefaultResultOrder();
    setDefaultResultOrder('ipv4first');
    try {
      const expected = await lookup('localhost', { all: true, order: 'verbatim' });
      // `localhost` is refused by name first, so only this opt-out lets the
      // policy reach the default resolver without the network.
      const policy = new UrlPolicy({ allowPrivateAddresses: true });
      const allowed = await policy.assertAllowed('http://localhost/');
      assert.deepEqual(
        allowed.addresses.map((entry) => entry.address),
        expected.map((answer) => answer.address),
      );
    } finally {
      setDefaultResultOrder(previousOrder);
    }
  });
});

describe('URL policy: schemes, credentials and hostnames', () => {
  const policy = new UrlPolicy({ resolve: publicResolver });

  it('refuses non-HTTP schemes', async () => {
    assert.equal(await refusalReason(policy, 'file:///etc/passwd'), 'disallowed-scheme');
    assert.equal(await refusalReason(policy, 'gopher://example.com/'), 'disallowed-scheme');
  });

  it('refuses credentials in the authority', async () => {
    assert.equal(
      await refusalReason(policy, 'https://user:pass@example.com/'),
      'credentials-in-url',
    );
  });

  it('refuses local namespaces even before DNS', async () => {
    assert.equal(await refusalReason(policy, 'http://localhost:6379/'), 'local-hostname');
    assert.equal(await refusalReason(policy, 'http://redis.internal/'), 'local-hostname');
    assert.equal(await refusalReason(policy, 'http://printer.local/'), 'local-hostname');
  });

  it('refuses a local namespace that ends with the dot of the DNS root', async () => {
    assert.equal(await refusalReason(policy, 'http://localhost./'), 'local-hostname');
    assert.equal(await refusalReason(policy, 'http://redis.internal./'), 'local-hostname');
    assert.equal(await refusalReason(policy, 'http://printer.LOCAL./'), 'local-hostname');
  });

  it('refuses a URL that is not absolute', async () => {
    assert.equal(await refusalReason(policy, '/relative/path'), 'unparseable');
  });
});

describe('URL policy: a refusal keeps its own error code', () => {
  it('reports a refused target as URL_REFUSED, not as an unreachable site', async () => {
    const { checkReadiness } = await import('../../src/readiness/index.js');
    const neverCalled = fetchWith(async () => {
      throw new Error('the scanner should not have connected');
    });

    await assert.rejects(
      () => checkReadiness('http://169.254.169.254', { fetch: neverCalled }),
      (error: unknown) =>
        error instanceof UrlRefusedError &&
        error.code === 'URL_REFUSED' &&
        error.reason === 'non-public-address' &&
        error.message.startsWith('will not scan'),
    );
  });
});

describe('URL policy: a name without a public address gets no connection', () => {
  const NO_ADDRESS: readonly [string, () => Promise<readonly string[]>, RegExp][] = [
    [
      'a name that does not resolve',
      async () => {
        throw new Error('getaddrinfo ENOTFOUND typo.example');
      },
      /^could not reach https:\/\/typo\.example \(could not resolve typo\.example: getaddrinfo ENOTFOUND typo\.example\): check the domain/,
    ],
    [
      'a name that resolves to no address',
      async () => [],
      /^could not reach https:\/\/typo\.example \(typo\.example resolved to no addresses\): check the domain/,
    ],
  ];

  for (const [name, resolveDns, message] of NO_ADDRESS) {
    it(`reports ${name} as TARGET_UNREACHABLE and sends no request`, async () => {
      const { checkReadiness } = await import('../../src/readiness/index.js');
      const transport = routedFetch(GOOD_ROUTES);

      await assert.rejects(
        () => checkReadiness('https://typo.example', { fetch: transport.fetch, resolveDns }),
        (error: unknown) => {
          assert.ok(error instanceof TargetUnreachableError, String(error));
          assert.equal(error.code, 'TARGET_UNREACHABLE');
          assert.deepEqual(error.details, {
            origin: 'https://typo.example',
            kind: 'dns',
            access: 'unreachable',
          });
          assert.match(error.message, message);
          return true;
        },
      );
      assert.deepEqual(transport.requests, []);
    });
  }

  const INTERNAL: readonly [string, string][] = [
    ['a private address', '10.0.0.7'],
    ['a loopback address', '127.0.0.1'],
    ['a link-local address', '169.254.10.10'],
    ['the metadata address', '169.254.169.254'],
    ['an IPv6 loopback address', '::1'],
  ];

  for (const [name, address] of INTERNAL) {
    it(`refuses a name that resolves to ${name} with URL_REFUSED and sends no request`, async () => {
      const { checkReadiness } = await import('../../src/readiness/index.js');
      const transport = routedFetch(GOOD_ROUTES);

      await assert.rejects(
        () =>
          checkReadiness('https://inside.example', {
            fetch: transport.fetch,
            resolveDns: async () => [address],
          }),
        (error: unknown) => {
          assert.ok(error instanceof UrlRefusedError, String(error));
          assert.equal(error.code, 'URL_REFUSED');
          assert.equal(error.reason, 'non-public-address');
          assert.match(error.message, /^will not scan https:\/\/inside\.example: /);
          return true;
        },
      );
      assert.deepEqual(transport.requests, []);
    });
  }
});

describe('URL policy: allowlist and opt-outs', () => {
  it('refuses anything outside a configured allowlist', async () => {
    const policy = new UrlPolicy({
      resolve: publicResolver,
      allowedHosts: ['example.com', '.trusted.test'],
    });
    await policy.assertAllowed('https://example.com/');
    await policy.assertAllowed('https://api.trusted.test/');
    assert.equal(await refusalReason(policy, 'https://elsewhere.test/'), 'not-in-allowlist');
  });

  it('permits internal addresses only when explicitly told to', async () => {
    const policy = new UrlPolicy({ allowPrivateAddresses: true, resolve: publicResolver });
    const allowed = await policy.assertAllowed('http://127.0.0.1:8080/');
    assert.equal(allowed.url.hostname, '127.0.0.1');
  });

  it('fails loudly rather than silently skipping checks when DNS is unavailable', async () => {
    const policy = new UrlPolicy({
      resolve: () => {
        throw new UnsupportedEnvironmentError('no dns');
      },
    });
    await assert.rejects(() => policy.assertAllowed('https://example.com/'));
  });
});

describe('URL policy: the parts of a URL that it reads', () => {
  const anyPublic = async (): Promise<string[]> => ['93.184.216.34'];

  it('gives back the URL object that it got', async () => {
    const policy = new UrlPolicy({ resolve: publicResolver });
    const target = new URL('https://example.com/page');
    assert.equal((await policy.assertAllowed(target)).url, target);
  });

  it.each([
    ['a user name only', 'https://user@example.com/'],
    ['a password only', 'https://:secret@example.com/'],
  ])('refuses a URL with %s, and names the host', async (_what, url) => {
    const refusal = await new UrlPolicy({ resolve: publicResolver }).check(url);
    assert.ok(refusal instanceof UrlRefusedError);
    assert.equal(refusal.reason, 'credentials-in-url');
    assert.equal(refusal.message, 'refusing to fetch a URL carrying credentials in its authority');
    assert.deepEqual(refusal.details, { host: 'example.com' });
  });

  it('matches an allowlist entry with a dot to the host itself and to its subdomains only', async () => {
    const policy = new UrlPolicy({ resolve: anyPublic, allowedHosts: [' .Trusted.test '] });
    await policy.assertAllowed('https://trusted.test/');
    await policy.assertAllowed('https://api.trusted.test/');
    assert.equal(await refusalReason(policy, 'https://nottrusted.test/'), 'not-in-allowlist');
    assert.equal(
      await refusalReason(policy, 'https://trusted.test.evil.example/'),
      'not-in-allowlist',
    );
  });

  it('matches an allowlist entry without a dot to that host only', async () => {
    const policy = new UrlPolicy({ resolve: anyPublic, allowedHosts: ['trusted.test'] });
    await policy.assertAllowed('https://TRUSTED.test/');
    assert.equal(await refusalReason(policy, 'https://api.trusted.test/'), 'not-in-allowlist');
  });

  it('allows no host for an empty allowlist entry', async () => {
    const policy = new UrlPolicy({ resolve: anyPublic, allowedHosts: ['', '  '] });
    assert.equal(await refusalReason(policy, 'https://example.com/'), 'not-in-allowlist');
  });

  it('refuses a name when the resolver gives a text that is no address', async () => {
    const policy = new UrlPolicy({ resolve: async () => ['not-an-address'] });
    const refusal = await policy.check('https://example.com/');
    assert.ok(refusal instanceof UrlRefusedError);
    assert.equal(
      refusal.message,
      'refusing to fetch example.com: it resolves to not-an-address, which is a reserved address',
    );
    assert.deepEqual(refusal.details, {
      hostname: 'example.com',
      address: 'not-an-address',
      addressClass: 'reserved',
    });
  });
});

describe('URL policy: a runtime without node:dns', () => {
  afterEach(() => {
    vi.doUnmock('node:dns/promises');
    vi.resetModules();
  });

  async function policyWithoutDns(options: { requireDns?: boolean }): Promise<UrlPolicy> {
    vi.resetModules();
    vi.doMock('node:dns/promises', () => {
      throw new Error('no such module');
    });
    const module = await import('../../src/net/url-policy.js');
    return new module.UrlPolicy(options);
  }

  it('refuses to check a name, and says what the caller can do', async () => {
    const policy = await policyWithoutDns({});
    await assert.rejects(
      () => policy.assertAllowed('https://example.com/'),
      (error: unknown) =>
        (error as { code?: unknown }).code === 'UNSUPPORTED_ENVIRONMENT' &&
        (error as Error).message ===
          'this runtime has no node:dns, so outbound addresses cannot be checked. ' +
            'Pass a resolver as urlPolicy.resolve, or set urlPolicy.requireDns to false ' +
            'if an egress firewall enforces the same policy.',
    );
  });

  it('allows a name without an address when the caller turned the DNS requirement off', async () => {
    const policy = await policyWithoutDns({ requireDns: false });
    const allowed = await policy.assertAllowed('https://example.com/');
    assert.deepEqual(allowed.addresses, []);
    // An IP literal needs no DNS, and the policy still classifies it.
    await assert.rejects(() => policy.assertAllowed('http://127.0.0.1/'));
  });
});

describe('address text: what is an IP literal, and its class', () => {
  it.each([
    ['8.8.8.8', 'public'],
    ['01.2.3.4', 'public'],
    ['255.255.255.255', 'reserved'],
    ['127.0.0.1', 'loopback'],
    ['10.0.0.1', 'private'],
    ['::', 'unspecified'],
    ['::1', 'loopback'],
    ['[::1]', 'loopback'],
    // Outside 2000::/3, so not on the public internet.
    ['1::', 'reserved'],
    ['1:2:3:4:5:6:7:8', 'reserved'],
    ['2606:4700::1111', 'public'],
    ['2001:4860:4860::8888', 'public'],
    ['2001:db8:0:0:0:0:0:1', 'documentation'],
    ['fe80::1', 'link-local'],
    ['fc00::1', 'private'],
    ['ff02::1', 'multicast'],
    ['::ffff:8.8.8.8', 'public'],
    ['::ffff:10.0.0.1', 'private'],
    ['64:ff9b::7f00:1', 'loopback'],
  ])('classifies %s as %s', (text, expected) => {
    assert.equal(classifyAddressText(text), expected);
  });

  it.each([
    '256.1.1.1',
    '1.2.3',
    '1.2.3.4.5',
    '1..2.3',
    '1234.1.1.1',
    'a.b.c.d',
    '1.2.3.-4',
    '1234',
    '1::2::3',
    '1:2',
    '1:2:3:4:5:6:7',
    '1:2:3:4:5:6:7:8:9',
    '[::1',
    '::1]',
    ':1',
    '1:',
    'gggg::1',
    '12345::1',
    '::ffff:999.0.0.1',
  ])('does not take %s for an IP literal', (text) => {
    assert.equal(classifyAddressText(text), null);
  });

  it('gives the 16 bytes of an IPv6 address with and without the short form', () => {
    const full = parseIpv6('2001:db8:0:0:0:0:0:1')?.bytes;
    assert.deepEqual(full, [0x20, 0x01, 0x0d, 0xb8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]);
    assert.deepEqual(parseIpv6('2001:db8::1')?.bytes, full);
    assert.deepEqual(parseIpv6('[2001:DB8::1]')?.bytes, full);
    assert.deepEqual(parseIpv6('::ffff:10.0.0.1')?.bytes.slice(10), [255, 255, 10, 0, 0, 1]);
    assert.deepEqual(parseIpv6('1::')?.bytes.slice(0, 3), [0, 1, 0]);
  });
});
