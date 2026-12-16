function isPrivateIpv4Tuple(parts: number[]): boolean {
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local & cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a >= 224) return true; // multicast / reserved
  return false;
}

function parseIpv4Literal(host: string): number[] | null {
  // Dotted-quad decimal
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) {
    const parts = host.split('.').map((p) => Number(p));
    if (parts.every((n) => n >= 0 && n <= 255)) return parts;
    return null;
  }
  // Single integer / hex / octal IPv4 forms (e.g. 2130706433, 0x7f000001, 017700000001)
  if (/^(0x[0-9a-f]+|0[0-7]*|\d+)$/i.test(host)) {
    const num = host.toLowerCase().startsWith('0x')
      ? parseInt(host, 16)
      : host.startsWith('0') && host.length > 1
        ? parseInt(host, 8)
        : Number(host);
    if (Number.isFinite(num) && num >= 0 && num <= 0xffffffff) {
      return [
        (num >>> 24) & 0xff,
        (num >>> 16) & 0xff,
        (num >>> 8) & 0xff,
        num & 0xff,
      ];
    }
  }
  return null;
}

function isPrivateIpv6(rawHost: string): boolean {
  let host = rawHost.toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) {
    host = host.slice(1, -1);
  }
  // Strip zone ID if present (e.g. fe80::1%eth0)
  const zoneIdx = host.indexOf('%');
  if (zoneIdx !== -1) host = host.slice(0, zoneIdx);

  if (!host.includes(':')) return false;

  // Handle IPv4-mapped IPv6 (e.g. ::ffff:127.0.0.1 or ::ffff:7f00:1)
  const mappedDotMatch = host.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
  if (mappedDotMatch) {
    const v4 = parseIpv4Literal(mappedDotMatch[1]);
    return !v4 || isPrivateIpv4Tuple(v4);
  }
  const mappedHexMatch = host.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
  if (mappedHexMatch) {
    const hi = parseInt(mappedHexMatch[1], 16);
    const lo = parseInt(mappedHexMatch[2], 16);
    return isPrivateIpv4Tuple([(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff]);
  }

  if (host === '::' || host === '::1') return true;
  if (/^0+:0+:0+:0+:0+:0+:0+:[01]$/.test(host)) return true;

  const firstHextetStr = host.split(':')[0];
  if (firstHextetStr) {
    const firstHextet = parseInt(firstHextetStr, 16);
    if (Number.isFinite(firstHextet)) {
      // fc00::/7 (ULA)
      if ((firstHextet & 0xfe00) === 0xfc00) return true;
      // fe80::/10 (link-local)
      if ((firstHextet & 0xffc0) === 0xfe80) return true;
      // ff00::/8 (multicast)
      if ((firstHextet & 0xff00) === 0xff00) return true;
    }
  }

  return false;
}

export function isPrivateOrReservedHost(hostname: string): boolean {
  const host = String(hostname || '').trim().toLowerCase().replace(/\.$/, '');
  if (!host) return true;

  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host === 'metadata.google.internal'
  ) {
    return true;
  }

  if (host.includes(':')) {
    return isPrivateIpv6(host);
  }

  const ipv4 = parseIpv4Literal(host);
  if (ipv4) {
    return isPrivateIpv4Tuple(ipv4);
  }

  return false;
}

export function assertSafePublicUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(String(rawUrl || '').trim());
  } catch {
    throw new Error(`Invalid URL: ${rawUrl}`);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported URL protocol: ${parsed.protocol}`);
  }

  if (isPrivateOrReservedHost(parsed.hostname)) {
    throw new Error(`Blocked unsafe or private destination host: ${parsed.hostname}`);
  }

  return parsed;
}
