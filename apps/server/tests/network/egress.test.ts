import { describe, expect, it } from 'vitest';
import { isPublicAddress } from '../../src/infrastructure/scraper/address-policy.js';
import { createDialer, systemNetworkIo } from '../../src/infrastructure/scraper/dialer.js';
import { isAllowedUrl, targetUrl } from '../../src/infrastructure/scraper/target.js';

describe('address policy', () => {
  it.each(['93.184.215.14', '8.8.8.8', '2606:4700:4700::1111', '2a00:1450:4001::200e'])(
    'allows %s',
    (address) => {
      expect(isPublicAddress(address)).toBe(true);
    },
  );

  it.each([
    '0.0.0.0',
    '10.1.2.3',
    '100.64.0.1',
    '100.100.100.200',
    '127.0.0.1',
    '127.255.255.254',
    '169.254.169.254',
    '168.63.129.16',
    '172.16.0.1',
    '172.31.255.255',
    '192.0.0.192',
    '192.168.1.1',
    '198.18.0.1',
    '203.0.113.9',
    '224.0.0.1',
    '255.255.255.255',
    '::',
    '::1',
    '::ffff:127.0.0.1',
    '::ffff:93.184.215.14',
    '64:ff9b::a9fe:a9fe',
    'fc00::1',
    'fd00:ec2::254',
    'fe80::1',
    'fe80::1%eth0',
    'ff02::1',
    '2001::1',
    '2001:db8::1',
    '2002:7f00:1::1',
    '3fff::1',
    'localhost',
    '',
  ])('refuses %s', (address) => {
    expect(isPublicAddress(address)).toBe(false);
  });
});

describe('dialer', () => {
  const never = () => {
    throw new Error('no connection may be attempted');
  };
  const signal = new AbortController().signal;
  const resolvingTo = (...addresses: string[]) =>
    createDialer({ lookup: () => Promise.resolve(addresses), connect: never });

  it.each(['evil.example', 'localhost', '127.0.0.1', 'site.fixture.example.'])(
    'refuses the undeclared or unusable host %s',
    async (host) => {
      const dialer = resolvingTo('93.184.215.14');
      await expect(dialer.dial(host, ['site.fixture.example'], signal)).rejects.toMatchObject({
        code: 'ACCESS_DENIED',
      });
    },
  );

  it.each([
    [['127.0.0.1']],
    [['169.254.169.254']],
    [['93.184.215.14', '10.0.0.1']],
    [['93.184.215.14', '::1']],
  ])('refuses a name that resolves to %j, without connecting', async (addresses) => {
    await expect(
      resolvingTo(...addresses).dial('a.example', ['a.example'], signal),
    ).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  });

  it('fails when a name has no address', async () => {
    await expect(resolvingTo().dial('a.example', ['a.example'], signal)).rejects.toThrow(
      'no address',
    );
  });

  it('stops waiting for a lookup once aborted', async () => {
    const dialer = createDialer({ lookup: () => new Promise(() => undefined), connect: never });
    const controller = new AbortController();
    const pending = dialer.dial('a.example', ['a.example'], controller.signal);
    controller.abort();
    await expect(pending).rejects.toThrow('abort');
    await expect(dialer.dial('a.example', ['a.example'], controller.signal)).rejects.toThrow(
      'abort',
    );
  });

  it('uses the system resolver and sockets by default', async () => {
    await expect(systemNetworkIo.lookup('localhost')).resolves.not.toHaveLength(0);
    const socket = systemNetworkIo.connect('127.0.0.1', 9);
    socket.on('error', () => undefined);
    socket.destroy();
  });
});

describe('targets', () => {
  it('keeps the host whatever the path says', () => {
    expect(targetUrl('a.example', '/x/../../@evil.example', { q: 'a&b=#' }).href).toBe(
      'https://a.example/@evil.example?q=a%26b%3D%23',
    );
  });

  it('refuses an oversized request line', () => {
    expect(() => targetUrl('a.example', '/', { q: 'x'.repeat(9000) })).toThrow('too long');
  });

  it.each([
    'http://a.example/',
    'https://a.example:8443/',
    'https://user@a.example/',
    'https://:secret@a.example/',
    'https://a.example.evil.example/',
    'https://127.0.0.1/',
    'https://[::1]/',
    'ftp://a.example/',
  ])('does not follow %s', (url) => {
    expect(isAllowedUrl(new URL(url), ['a.example'])).toBe(false);
  });

  it('follows an allowed URL', () => {
    expect(isAllowedUrl(new URL('https://a.example:443/x?y'), ['a.example'])).toBe(true);
  });
});
