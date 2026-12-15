// SSRF & destination policy for outbound FileMaker Server connections.
// Resolves DNS once, validates every candidate A/AAAA record, normalizes IPv4-mapped IPv6,
// rejects loopback/link-local/multicast/unspecified/cloud-metadata addresses, and requires
// explicit operator allowedCidrs entries for private/LAN IPs while allowing public FMS hosts.
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { FmsWireError } from './errors.ts';
import type { FmsAllowedHostConfig, FmsTarget, FmsWireConfig } from './types.ts';

export interface ValidatedDestination {
  host: string;
  port: number;
  resolvedIp: string;
  family: 4 | 6;
  entry: FmsAllowedHostConfig;
}

/** Parse a user-supplied host or host:port (supporting bracketed IPv6). Rejects URLs, paths, userinfo, and whitespace. */
export function parseFmsTarget(raw: string): FmsTarget {
  if (typeof raw !== 'string') throw new FmsWireError('invalid-target', 'FileMaker Server host is required');
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 255 || /[\s/?#@\\]/.test(trimmed) || trimmed.includes('://')) {
    throw new FmsWireError('invalid-target', 'Enter a bare hostname or host:port (no scheme, path, or credentials)');
  }
  let host: string;
  let port = 5003;
  if (trimmed.startsWith('[')) {
    const close = trimmed.indexOf(']');
    if (close < 2) throw new FmsWireError('invalid-target', 'Malformed bracketed IPv6 host');
    host = trimmed.slice(1, close);
    const rest = trimmed.slice(close + 1);
    if (rest) {
      if (!/^:\d{1,5}$/.test(rest)) throw new FmsWireError('invalid-target', 'Invalid port after IPv6 host');
      port = Number(rest.slice(1));
    }
    if (isIP(host) !== 6) throw new FmsWireError('invalid-target', 'Bracketed host must be a valid IPv6 literal');
  } else {
    const colons = trimmed.split(':').length - 1;
    if (colons === 0) {
      host = trimmed;
    } else if (colons === 1) {
      const idx = trimmed.indexOf(':');
      host = trimmed.slice(0, idx);
      const portStr = trimmed.slice(idx + 1);
      if (!/^\d{1,5}$/.test(portStr)) throw new FmsWireError('invalid-target', 'Invalid port number');
      port = Number(portStr);
    } else if (isIP(trimmed) === 6) {
      host = trimmed;
    } else {
      throw new FmsWireError('invalid-target', 'Invalid FileMaker Server host syntax');
    }
  }
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new FmsWireError('invalid-target', 'Host and port (1-65535) are required');
  }
  return { host: host.toLowerCase(), port };
}

function ipv4ToUint32(ip: string): number {
  const parts = ip.split('.').map(Number);
  return (((parts[0] << 24) >>> 0) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
}

function ipv6ToBigInt(ip: string): bigint {
  const [head, tail] = ip.split('::');
  const headParts = head ? head.split(':').filter(Boolean) : [];
  const tailParts = tail !== undefined ? tail.split(':').filter(Boolean) : [];
  const expandPart = (p: string): number[] => {
    if (p.includes('.')) {
      const v = ipv4ToUint32(p);
      return [(v >>> 16) & 0xffff, v & 0xffff];
    }
    return [parseInt(p, 16)];
  };
  const left = headParts.flatMap(expandPart);
  const right = tailParts.flatMap(expandPart);
  const fill = 8 - left.length - right.length;
  if (fill < 0 || (tail === undefined && fill !== 0)) {
    throw new FmsWireError('invalid-target', 'Malformed IPv6 address');
  }
  const groups = [...left, ...new Array<number>(fill).fill(0), ...right];
  let acc = 0n;
  for (const g of groups) acc = (acc << 16n) | BigInt(g & 0xffff);
  return acc;
}

/** Normalize IPv4-mapped IPv6 (::ffff:a.b.c.d) to canonical IPv4 so all IPv4 checks apply uniformly. */
export function normalizeIp(ip: string): { ip: string; family: 4 | 6 } {
  const fam = isIP(ip);
  if (fam === 4) return { ip, family: 4 };
  if (fam === 6) {
    const val = ipv6ToBigInt(ip);
    const mappedPrefix = 0xffffn << 32n;
    if ((val >> 32n) === 0xffffn && (val & ~0xffffffffn) === mappedPrefix) {
      const v4 = Number(val & 0xffffffffn);
      return {
        ip: `${(v4 >>> 24) & 0xff}.${(v4 >>> 16) & 0xff}.${(v4 >>> 8) & 0xff}.${v4 & 0xff}`,
        family: 4,
      };
    }
    return { ip: ip.toLowerCase(), family: 6 };
  }
  throw new FmsWireError('invalid-target', `Not a valid IP address: ${ip}`);
}

function matchCidr(ip: string, family: 4 | 6, cidr: string): boolean {
  const [net, prefixStr] = cidr.split('/');
  const netNorm = normalizeIp(net);
  if (netNorm.family !== family) return false;
  const maxBits = family === 4 ? 32 : 128;
  const prefix = prefixStr === undefined ? maxBits : Number(prefixStr);
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > maxBits) return false;
  if (prefix === 0) return true;
  if (family === 4) {
    const mask = (0xffffffff << (32 - prefix)) >>> 0;
    return ((ipv4ToUint32(ip) & mask) >>> 0) === ((ipv4ToUint32(netNorm.ip) & mask) >>> 0);
  }
  const shift = BigInt(128 - prefix);
  return (ipv6ToBigInt(ip) >> shift) === (ipv6ToBigInt(netNorm.ip) >> shift);
}

const ALWAYS_DENIED_CIDRS_V4 = [
  '0.0.0.0/8',        // unspecified / "this" network
  '127.0.0.0/8',      // loopback
  '169.254.0.0/16',   // link-local & cloud metadata (169.254.169.254)
  '224.0.0.0/4',      // multicast
  '240.0.0.0/4',      // reserved / broadcast
];

const PRIVATE_CIDRS_V4 = [
  '10.0.0.0/8',
  '100.64.0.0/10',    // CGNAT
  '172.16.0.0/12',
  '192.168.0.0/16',
];

const ALWAYS_DENIED_CIDRS_V6 = [
  '::/128',           // unspecified
  '::1/128',          // loopback
  'fe80::/10',        // link-local
  'ff00::/8',         // multicast
];

const PRIVATE_CIDRS_V6 = [
  'fc00::/7',         // unique local (ULA)
];

function isAlwaysDenied(ip: string, family: 4 | 6): boolean {
  const list = family === 4 ? ALWAYS_DENIED_CIDRS_V4 : ALWAYS_DENIED_CIDRS_V6;
  return list.some((c) => matchCidr(ip, family, c));
}

function isPrivate(ip: string, family: 4 | 6): boolean {
  const list = family === 4 ? PRIVATE_CIDRS_V4 : PRIVATE_CIDRS_V6;
  return list.some((c) => matchCidr(ip, family, c));
}

/**
 * Validate a target against SSRF/network policy (plus optional operator overrides in allowedHosts),
 * resolve DNS once, validate every returned IP, and return the pinned IP to connect to
 * (while keeping the requested hostname for TLS SNI).
 */
export async function resolveAndValidateTarget(
  target: FmsTarget,
  config: FmsWireConfig,
): Promise<ValidatedDestination> {
  const hostLower = target.host.toLowerCase();
  const configured = config.allowedHosts.find(
    (h) => h.host.toLowerCase() === hostLower && (h.port ?? 5003) === target.port,
  );
  if (!configured && config.allowPublicHosts === false) {
    throw new FmsWireError(
      'host-not-allowed',
      `FileMaker Server ${target.host}:${target.port} is not in the configured allowedHosts policy`,
    );
  }
  const entry: FmsAllowedHostConfig = configured ?? {
    host: hostLower,
    port: target.port,
    allowInsecureTlsOptIn: true,
  };

  let rawAddresses: Array<{ address: string; family: number }>;
  const literalFam = isIP(target.host);
  if (literalFam === 4 || literalFam === 6) {
    rawAddresses = [{ address: target.host, family: literalFam }];
  } else {
    try {
      rawAddresses = await lookup(target.host, { all: true, verbatim: false });
    } catch {
      throw new FmsWireError('fms-unreachable', `Could not resolve FileMaker Server host ${target.host}`);
    }
  }
  if (!rawAddresses.length) {
    throw new FmsWireError('fms-unreachable', `No DNS records returned for ${target.host}`);
  }

  const normalized: Array<{ ip: string; family: 4 | 6 }> = [];
  for (const r of rawAddresses) {
    const n = normalizeIp(r.address);
    if (isAlwaysDenied(n.ip, n.family)) {
      throw new FmsWireError('host-not-allowed', `Resolved address for ${target.host} is in a forbidden network range`);
    }
    if (entry.allowedCidrs && entry.allowedCidrs.length > 0) {
      if (!entry.allowedCidrs.some((cidr) => matchCidr(n.ip, n.family, cidr))) {
        throw new FmsWireError('host-not-allowed', `Resolved address for ${target.host} is outside configured allowedCidrs`);
      }
    } else if (isPrivate(n.ip, n.family)) {
      throw new FmsWireError(
        'host-not-allowed',
        `Resolved private address for ${target.host} requires an explicit allowedCidrs entry`,
      );
    }
    normalized.push(n);
  }

  const chosen = normalized[0];
  return {
    host: target.host,
    port: target.port,
    resolvedIp: chosen.ip,
    family: chosen.family,
    entry,
  };
}
