import { describe, it, expect } from 'vitest';
import { assertSafePublicUrl, isPrivateOrReservedHost } from '../utils/url-safety';

describe('Outbound URL Safety Guard (SSRF Protection)', () => {
  it('allows standard public http/https URLs', () => {
    expect(assertSafePublicUrl('https://example.com/article').hostname).toBe('example.com');
    expect(assertSafePublicUrl('http://news.ycombinator.com/item?id=1').hostname).toBe('news.ycombinator.com');
    expect(assertSafePublicUrl('https://1.1.1.1/dns-query').hostname).toBe('1.1.1.1');
  });

  it('blocks non-http(s) schemes', () => {
    expect(() => assertSafePublicUrl('file:///etc/passwd')).toThrow();
    expect(() => assertSafePublicUrl('javascript:alert(1)')).toThrow();
    expect(() => assertSafePublicUrl('ftp://example.com/file')).toThrow();
    expect(() => assertSafePublicUrl('data:text/html,<h1>hi</h1>')).toThrow();
  });

  it('blocks localhost, .local, .internal, and metadata hostnames', () => {
    for (const host of ['localhost', 'sub.localhost', 'printer.local', 'service.internal', 'metadata.google.internal']) {
      expect(isPrivateOrReservedHost(host)).toBe(true);
      expect(() => assertSafePublicUrl(`http://${host}/secret`)).toThrow();
    }
  });

  it('blocks loopback, private, CGNAT, link-local/metadata, and integer-encoded IPv4 addresses', () => {
    const blockedUrls = [
      'http://127.0.0.1/',
      'http://127.1.2.3:8080/',
      'http://0.0.0.0/',
      'http://10.0.0.1/',
      'http://172.16.0.1/',
      'http://172.31.255.254/',
      'http://192.168.1.1/',
      'http://169.254.169.254/latest/meta-data/',
      'http://100.64.0.1/',
      'http://2130706433/',
      'http://0x7f000001/',
    ];
    for (const url of blockedUrls) {
      expect(() => assertSafePublicUrl(url)).toThrow();
    }
    expect(assertSafePublicUrl('http://172.32.0.1/').hostname).toBe('172.32.0.1');
  });

  it('blocks IPv6 loopback, unspecified, ULA, link-local, and IPv4-mapped private addresses', () => {
    const blockedV6 = [
      'http://[::1]/',
      'http://[::]/',
      'http://[fc00::1]/',
      'http://[fd12:3456::1]/',
      'http://[fe80::1]/',
      'http://[::ffff:127.0.0.1]/',
      'http://[::ffff:169.254.169.254]/',
      'http://[::ffff:7f00:1]/',
    ];
    for (const url of blockedV6) {
      expect(() => assertSafePublicUrl(url)).toThrow();
    }
  });
});
