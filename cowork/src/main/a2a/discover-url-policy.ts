/**
 * Politique d'URL de `a2a.discover` : https seulement, pas de bouclage,
 * pas d'adresse privée. Les plages sont des octets, pas des littéraux pointés.
 *
 * @module main/a2a/discover-url-policy
 */

import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

interface ResolvedAddress {
  address: string;
  family?: number;
}

export const DISCOVER_ALLOWED_SCHEMES = ['https:'] as const;

export const DISCOVER_REFUSED_HOSTNAMES = ['localhost'] as const;

export const DISCOVER_REFUSED_HOSTNAME_SUFFIXES = ['.localhost'] as const;

/** Une URL WHATWG garde les crochets autour d'un littéral IPv6. `isIP` les refuse. */
export function stripDiscoverHostBrackets(hostname: string): string {
  if (hostname.startsWith('[') && hostname.endsWith(']') && hostname.length > 2) {
    return hostname.slice(1, -1);
  }
  return hostname;
}

/** Plages IPv4 refusées. `bMin`/`bMax` bornent le second octet. */
export const DISCOVER_REFUSED_IPV4_RANGES: readonly { a: number; bMin: number; bMax: number }[] = [
  { a: 0, bMin: 0, bMax: 255 },
  { a: 10, bMin: 0, bMax: 255 },
  { a: 100, bMin: 64, bMax: 127 },
  { a: 127, bMin: 0, bMax: 255 },
  { a: 169, bMin: 254, bMax: 254 },
  { a: 172, bMin: 16, bMax: 31 },
  { a: 192, bMin: 168, bMax: 168 },
];

export interface DiscoverUrlVerdict {
  ok: boolean;
  error?: string;
  cardUrl?: string;
}

export type DiscoverLookup = (
  hostname: string,
  options: { all: true; verbatim: true },
) => Promise<readonly ResolvedAddress[] | ResolvedAddress>;

function isRefusedIPv4(parts: readonly number[]): boolean {
  const a = parts[0];
  const b = parts[1];
  if (a === undefined || b === undefined || parts.length !== 4) return true;
  return DISCOVER_REFUSED_IPV4_RANGES.some(
    (range) => a === range.a && b >= range.bMin && b <= range.bMax,
  );
}

function parseDottedIPv4(host: string): number[] | null {
  const parts = host.split('.');
  if (parts.length !== 4) return null;
  if (parts.some((part) => !/^\d{1,3}$/.test(part) || (part.length > 1 && part.startsWith('0')))) {
    return null;
  }
  const nums = parts.map((part) => Number(part));
  if (nums.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return null;
  return nums;
}

function parseIntegerIPv4(host: string): number[] | null {
  if (!/^\d+$/.test(host)) return null;
  const value = Number(host);
  if (!Number.isSafeInteger(value) || value < 0 || value > 0xffffffff) return null;
  return [(value >>> 24) & 255, (value >>> 16) & 255, (value >>> 8) & 255, value & 255];
}

function expandIPv6(host: string): number[] | null {
  let value = host.toLowerCase();
  if (value.startsWith('[') && value.endsWith(']')) value = value.slice(1, -1);
  if (value.includes('.')) {
    const lastColon = value.lastIndexOf(':');
    const tail = parseDottedIPv4(value.slice(lastColon + 1));
    if (!tail) return null;
    const hi = ((tail[0] ?? 0) << 8) | (tail[1] ?? 0);
    const lo = ((tail[2] ?? 0) << 8) | (tail[3] ?? 0);
    value = `${value.slice(0, lastColon)}:${hi.toString(16)}:${lo.toString(16)}`;
  }
  const halves = value.split('::');
  if (halves.length > 2) return null;
  const parseSide = (side: string | undefined): string[] => (side ? side.split(':').filter((part) => part.length > 0) : []);
  const left = parseSide(halves[0]);
  const right = halves.length === 2 ? parseSide(halves[1]) : [];
  if (halves.length === 1 && left.length !== 8) return null;
  const missing = 8 - left.length - right.length;
  if (missing < 0) return null;
  const full = halves.length === 2 ? [...left, ...Array<string>(missing).fill('0'), ...right] : left;
  if (full.length !== 8) return null;
  const words = full.map((part) => (/^[0-9a-f]{1,4}$/.test(part) ? parseInt(part, 16) : Number.NaN));
  if (words.some((part) => !Number.isInteger(part))) return null;
  return words;
}

function isRefusedIPv6(host: string): boolean {
  const words = expandIPv6(host);
  if (!words) return true;
  if (words.every((word) => word === 0)) return true;
  if (words.slice(0, 7).every((word) => word === 0) && words[7] === 1) return true;
  const head = words[0] ?? 0;
  if ((head & 0xffc0) === 0xfe80) return true;
  if ((head & 0xffc0) === 0xfec0) return true;
  if ((head & 0xfe00) === 0xfc00) return true;
  if (words.slice(0, 5).every((word) => word === 0) && words[5] === 0xffff) {
    const hi = words[6] ?? 0;
    const lo = words[7] ?? 0;
    return isRefusedIPv4([(hi >> 8) & 255, hi & 255, (lo >> 8) & 255, lo & 255]);
  }
  return false;
}

function refusedAddress(address: string): boolean {
  const host = stripDiscoverHostBrackets(address.toLowerCase());
  if (host.includes(':')) return isRefusedIPv6(host);
  const dotted = parseDottedIPv4(host);
  if (dotted) return isRefusedIPv4(dotted);
  const integer = parseIntegerIPv4(host);
  if (integer) return isRefusedIPv4(integer);
  return true;
}

function hostnameRefused(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  if ((DISCOVER_REFUSED_HOSTNAMES as readonly string[]).includes(host)) return true;
  return DISCOVER_REFUSED_HOSTNAME_SUFFIXES.some((suffix) => host.endsWith(suffix));
}

async function defaultLookup(
  hostname: string,
  options: { all: true; verbatim: true },
): Promise<ResolvedAddress[]> {
  return lookup(hostname, options);
}

function addressesOf(result: readonly ResolvedAddress[] | ResolvedAddress): string[] {
  const list = Array.isArray(result) ? result : [result];
  return list.map((entry) => entry.address);
}

/**
 * Décide si `discover` peut demander la carte. `cardUrl` ne contient pas
 * d'identifiants et conserve le préfixe de chemin.
 */
export async function assessDiscoverUrl(
  raw: string,
  lookupHost: DiscoverLookup = defaultLookup,
): Promise<DiscoverUrlVerdict> {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return { ok: false, error: 'Invalid URL' };
  }
  if (!(DISCOVER_ALLOWED_SCHEMES as readonly string[]).includes(parsed.protocol)) {
    return { ok: false, error: 'Only https URLs are accepted' };
  }
  parsed.username = '';
  parsed.password = '';
  parsed.hash = '';
  parsed.search = '';
  const hostname = stripDiscoverHostBrackets(parsed.hostname);
  if (!hostname || hostnameRefused(hostname)) {
    return { ok: false, error: 'Host is not allowed' };
  }

  const literal = isIP(hostname) !== 0 || parseIntegerIPv4(hostname) !== null || parseDottedIPv4(hostname) !== null;
  let addresses: string[] = [];
  if (literal) {
    addresses = [hostname];
  } else {
    try {
      addresses = addressesOf(await lookupHost(hostname, { all: true, verbatim: true }));
    } catch {
      return { ok: false, error: 'Host could not be resolved' };
    }
  }
  if (addresses.length === 0 || addresses.some((address) => refusedAddress(address))) {
    return { ok: false, error: 'Host address is not allowed' };
  }

  const base = parsed.toString().replace(/\/$/, '');
  return { ok: true, cardUrl: `${base}/.well-known/agent.json` };
}
