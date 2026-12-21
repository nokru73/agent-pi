import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';

/** Hard cap on redirect hops. Every Location is checked again before it is followed. */
export const MAX_REDIRECTS = 5;

export interface ResolvedAddress {
  address: string;
  family: number;
}

/** Promise form of `dns.lookup(hostname, { all: true })`, so tests can inject a resolver. */
export type LookupFn = (hostname: string, options: { all: true }) => Promise<readonly ResolvedAddress[]>;

export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

const V4_NETWORKS: ReadonlyArray<readonly [number, number]> = [
  [0x00000000, 8],
  [0x0a000000, 8],
  [0x64400000, 10],
  [0x7f000000, 8],
  [0xa9fe0000, 16],
  [0xac100000, 12],
  [0xc0a80000, 16],
  [0xe0000000, 4],
  [0xf0000000, 4],
];

async function defaultLookup(hostname: string, options: { all: true }): Promise<readonly ResolvedAddress[]> {
  const records = await dnsLookup(hostname, options);
  return records.map((record) => ({ address: record.address, family: record.family }));
}

function normalizeIp(ip: string): string {
  let text = ip.trim().toLowerCase();
  if (text.startsWith('[') && text.endsWith(']')) text = text.slice(1, -1);
  const zone = text.indexOf('%');
  if (zone !== -1) text = text.slice(0, zone);
  return text;
}

function parseIpv4(ip: string): number | undefined {
  const parts = ip.split('.');
  if (parts.length !== 4) return undefined;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return undefined;
    const octet = Number(part);
    if (octet > 255) return undefined;
    value = value * 256 + octet;
  }
  return value >>> 0;
}

function isPrivateV4(value: number): boolean {
  const ip = value >>> 0;
  for (const [base, bits] of V4_NETWORKS) {
    const shift = 32 - bits;
    const mask = shift === 0 ? 0 : (0xffffffff << shift) >>> 0;
    if ((ip & mask) === (base & mask)) return true;
  }
  return false;
}

function parseIpv6(ip: string): bigint | undefined {
  const text = normalizeIp(ip);
  if (text.length === 0 || !text.includes(':')) return undefined;
  const halves = text.split('::');
  if (halves.length > 2) return undefined;

  const parseSide = (side: string): number[] | undefined => {
    if (side.length === 0) return [];
    const parts = side.split(':');
    const groups: number[] = [];
    for (let index = 0; index < parts.length; index += 1) {
      const part = parts[index] ?? '';
      if (part.includes('.')) {
        if (index !== parts.length - 1) return undefined;
        const v4 = parseIpv4(part);
        if (v4 === undefined) return undefined;
        groups.push((v4 >>> 16) & 0xffff, v4 & 0xffff);
        continue;
      }
      if (!/^[0-9a-f]{1,4}$/.test(part)) return undefined;
      groups.push(Number.parseInt(part, 16));
    }
    return groups;
  };

  const left = parseSide(halves[0] ?? '');
  if (left === undefined) return undefined;
  if (halves.length === 1) {
    if (left.length !== 8) return undefined;
    return groupsToBigInt(left);
  }
  const right = parseSide(halves[1] ?? '');
  if (right === undefined) return undefined;
  if (left.length + right.length > 8) return undefined;
  const zeros = Array<number>(8 - left.length - right.length).fill(0);
  return groupsToBigInt([...left, ...zeros, ...right]);
}

function groupsToBigInt(groups: readonly number[]): bigint {
  let value = 0n;
  for (const group of groups) value = (value << 16n) + BigInt(group);
  return value;
}

function isPrivateV6(value: bigint): boolean {
  if (value === 0n || value === 1n) return true;
  if (Number((value >> 121n) & 0x7fn) === 0x7e) return true;
  if (Number((value >> 118n) & 0x3ffn) === 0x3fa) return true;
  if (Number((value >> 120n) & 0xffn) === 0xff) return true;
  if (value >> 32n === 0xffffn) return isPrivateV4(Number(value & 0xffffffffn));
  return false;
}

/** True for private, loopback, link-local, multicast, and otherwise reserved addresses. */
export function isPrivateOrReservedIp(ip: string): boolean {
  const normalized = normalizeIp(ip);
  if (normalized.includes(':')) {
    const v6 = parseIpv6(normalized);
    return v6 !== undefined && isPrivateV6(v6);
  }
  const v4 = parseIpv4(normalized);
  return v4 !== undefined && isPrivateV4(v4);
}

function unwrapHostname(hostname: string): string {
  let host = hostname.trim().toLowerCase();
  while (host.endsWith('.')) host = host.slice(0, -1);
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  const zone = host.indexOf('%');
  if (zone !== -1 && host.includes(':')) host = host.slice(0, zone);
  return host;
}

function isBlockedHostname(host: string): boolean {
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host.endsWith('.local')) return true;
  if (host.endsWith('.internal')) return true;
  return false;
}

function isBlockedResolvedAddress(address: string): boolean {
  const normalized = normalizeIp(address);
  if (isIP(normalized) === 0) return true;
  return isPrivateOrReservedIp(normalized);
}

/**
 * Accepts only credential-free http(s) URLs whose hostname is public.
 * IP literals are checked directly. Other names must resolve entirely to public addresses.
 */
export async function assertSafePublicUrl(rawUrl: string, lookupFn?: LookupFn): Promise<URL> {
  let url: URL;
  try {
    url = new URL(rawUrl.trim());
  } catch {
    throw new Error('Blocked URL: not a valid absolute URL.');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('Blocked URL: only http and https are allowed.');
  }
  if (url.username.length > 0 || url.password.length > 0) {
    throw new Error('Blocked URL: credentials are not allowed.');
  }

  const host = unwrapHostname(url.hostname);
  if (host.length === 0) throw new Error('Blocked URL: hostname is missing.');
  if (isBlockedHostname(host)) throw new Error(`Blocked URL: ${host} is not a public hostname.`);
  if (isIP(host) !== 0) {
    if (isPrivateOrReservedIp(host)) {
      throw new Error(`Blocked URL: ${host} is a private or reserved address.`);
    }
    return url;
  }

  const lookup = lookupFn ?? defaultLookup;
  let records: readonly ResolvedAddress[];
  try {
    records = await lookup(host, { all: true });
  } catch {
    throw new Error(`Blocked URL: unable to resolve ${host}.`);
  }
  if (records.length === 0) throw new Error(`Blocked URL: unable to resolve ${host}.`);
  for (const record of records) {
    if (isBlockedResolvedAddress(record.address)) {
      throw new Error(`Blocked URL: ${host} resolved to a private or reserved address.`);
    }
  }
  return url;
}

/** Resolve a redirect Location against the current URL and apply the public-URL policy. */
export async function resolveSafeRedirect(current: URL, location: string, lookupFn?: LookupFn): Promise<URL> {
  const trimmed = location.trim();
  if (trimmed.length === 0) throw new Error('Blocked URL: redirect is missing a Location header.');
  let next: URL;
  try {
    next = new URL(trimmed, current);
  } catch {
    throw new Error('Blocked URL: redirect Location is not a valid URL.');
  }
  return assertSafePublicUrl(next.href, lookupFn);
}

function isRedirectStatus(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

async function discardBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // The redirect body is unused.
  }
}

/**
 * GET a public URL with `redirect: 'manual'`. At most {@link MAX_REDIRECTS} hops are followed,
 * and each Location is rechecked with {@link assertSafePublicUrl}.
 */
export async function requestSafePublic(
  rawUrl: string,
  options: {
    fetchFn: FetchLike;
    lookupFn?: LookupFn;
    signal?: AbortSignal;
    headers?: Record<string, string>;
  },
): Promise<{ response: Response; url: URL }> {
  let current = await assertSafePublicUrl(rawUrl, options.lookupFn);
  for (let redirects = 0; ; redirects += 1) {
    if (options.signal?.aborted) {
      const reason = options.signal.reason;
      if (reason instanceof Error) throw reason;
      throw new DOMException('The operation was aborted.', 'AbortError');
    }
    const response = await options.fetchFn(current.href, {
      method: 'GET',
      redirect: 'manual',
      signal: options.signal,
      headers: options.headers,
    });
    if (!isRedirectStatus(response.status)) return { response, url: current };

    const location = response.headers.get('location');
    await discardBody(response);
    if (redirects >= MAX_REDIRECTS) {
      throw new Error(`Blocked URL: more than ${MAX_REDIRECTS} redirects.`);
    }
    if (location === null || location.trim() === '') {
      throw new Error('Blocked URL: redirect is missing a Location header.');
    }
    current = await resolveSafeRedirect(current, location, options.lookupFn);
  }
}
