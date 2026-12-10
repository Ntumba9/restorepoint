import { lookup } from 'node:dns/promises';
import { isIPv4, isIPv6 } from 'node:net';

/**
 * Host policy for registered customer databases.
 *
 * The API and the workers open Postgres connections to whatever host was
 * registered, from inside the platform VPC. Without a policy, an operator in
 * any organisation could point an instance at the loopback interface, at the
 * cloud metadata endpoint (169.254.169.254, or 169.254.170.2 for the ECS task
 * role) or at the platform's own database, and use the connection check as a
 * probe. The check below runs on registration and again before every job, so a
 * row that predates the policy is still refused at use time.
 *
 * Private and loopback addresses are blocked by default because a legitimate
 * customer database on a private network cannot be reached from the platform
 * VPC without peering anyway. A deployment that peers, or a developer running
 * a local database, sets ALLOW_PRIVATE_DATABASE_HOSTS=true. Link-local,
 * metadata, multicast and reserved addresses are refused either way.
 */
export class TargetHostRejected extends Error {
  override name = 'TargetHostRejected';
}

export interface HostPolicyOptions {
  /** Permit RFC1918, CGNAT and IPv6 unique-local addresses. */
  allowPrivate?: boolean;
}

const HOSTNAME =
  /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/i;

function ipv4ToInt(address: string): number | null {
  const parts = address.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    value = value * 256 + octet;
  }
  return value;
}

function inCidr(address: string, cidr: string): boolean {
  const parts = cidr.split('/');
  const network = parts[0] ?? '';
  const bits = Number(parts[1] ?? '32');
  const value = ipv4ToInt(address);
  const base = ipv4ToInt(network);
  if (value === null || base === null) return false;
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return (value & mask) === (base & mask);
}

// Never allowed, whatever the deployment opts into: these are the addresses
// that turn a connection attempt into a probe of the platform itself.
const BLOCKED_V4_ALWAYS: Array<[string, string]> = [
  ['0.0.0.0/8', 'this network'],
  ['169.254.0.0/16', 'link-local, which includes cloud metadata endpoints'],
  ['224.0.0.0/4', 'multicast'],
  ['240.0.0.0/4', 'reserved'],
];

// Allowed only when ALLOW_PRIVATE_DATABASE_HOSTS is set. Loopback sits here
// because a local development database lives on 127.0.0.1, while the platform's
// own database and the cloud metadata endpoints do not.
const BLOCKED_V4_PRIVATE: Array<[string, string]> = [
  ['127.0.0.0/8', 'loopback'],
  ['10.0.0.0/8', 'private range'],
  ['172.16.0.0/12', 'private range'],
  ['192.168.0.0/16', 'private range'],
  ['100.64.0.0/10', 'carrier-grade NAT range'],
];

/** Returns the reason an address is refused, or null when it is allowed. */
export function checkAddress(address: string, options: HostPolicyOptions = {}): string | null {
  const normalised = address.toLowerCase();

  // IPv4-mapped IPv6 (::ffff:127.0.0.1) is judged as the IPv4 address it wraps.
  if (normalised.startsWith('::ffff:') && isIPv4(normalised.slice('::ffff:'.length))) {
    return checkAddress(normalised.slice('::ffff:'.length), options);
  }

  if (isIPv4(normalised)) {
    for (const [cidr, reason] of BLOCKED_V4_ALWAYS) {
      if (inCidr(normalised, cidr)) return `${cidr} (${reason})`;
    }
    if (options.allowPrivate !== true) {
      for (const [cidr, reason] of BLOCKED_V4_PRIVATE) {
        if (inCidr(normalised, cidr)) return `${cidr} (${reason})`;
      }
    }
    return null;
  }

  if (!isIPv6(normalised)) return 'not an IP address';

  if (/^fe[89ab]/.test(normalised)) return 'IPv6 link-local address';
  if (/^ff/.test(normalised)) return 'IPv6 multicast address';
  if (normalised === '::' || normalised === '::1') {
    return options.allowPrivate === true ? null : 'IPv6 loopback or unspecified address';
  }
  if (/^f[cd]/.test(normalised)) {
    return options.allowPrivate === true ? null : 'IPv6 unique-local address (private range)';
  }
  return null;
}

function isIpLiteral(host: string): boolean {
  return isIPv4(host) || isIPv6(host);
}

export interface ResolvedTargetHost {
  /** The host as registered, used for TLS identity and for the certificate. */
  host: string;
  /** The address the connection actually opens, so a second lookup cannot differ. */
  address: string;
}

/**
 * Validates the host's syntax and every address it resolves to. Throws
 * TargetHostRejected with a reason that is safe to return to the caller: it
 * names the rule, never the internal address it resolved to.
 */
export async function assertTargetHostAllowed(
  host: string,
  options: HostPolicyOptions = {},
): Promise<void> {
  await resolveTargetHost(host, options);
}

/**
 * The same validation, returning the address to connect to. Connections use
 * this pinned address rather than the hostname so a DNS answer that changes
 * between the check and the connect cannot move the connection somewhere the
 * policy refused. TLS still verifies the registered hostname, which is passed
 * separately as the server name.
 */
export async function resolveTargetHost(
  host: string,
  options: HostPolicyOptions = {},
): Promise<ResolvedTargetHost> {
  const trimmed = host.trim();
  if (trimmed === '' || trimmed.length > 253) {
    throw new TargetHostRejected('host must be between 1 and 253 characters');
  }
  if (!isIpLiteral(trimmed) && !HOSTNAME.test(trimmed)) {
    throw new TargetHostRejected('host is not a valid hostname or IP address');
  }

  if (isIpLiteral(trimmed)) {
    const reason = checkAddress(trimmed, options);
    if (reason !== null) throw new TargetHostRejected(`host address is not allowed: ${reason}`);
    return { host: trimmed, address: trimmed };
  }

  let addresses: Array<{ address: string }>;
  try {
    addresses = await lookup(trimmed, { all: true, verbatim: true });
  } catch {
    throw new TargetHostRejected('host does not resolve');
  }
  if (addresses.length === 0) throw new TargetHostRejected('host does not resolve');

  for (const entry of addresses) {
    const reason = checkAddress(entry.address, options);
    if (reason !== null) throw new TargetHostRejected(`host address is not allowed: ${reason}`);
  }
  const first = addresses[0];
  if (first === undefined) throw new TargetHostRejected('host does not resolve');
  return { host: trimmed, address: first.address };
}
