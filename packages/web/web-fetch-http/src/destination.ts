/**
 * Which network destinations an anonymous fetch may reach: public unicast
 * addresses only. A name is resolved once, every address it resolves to must
 * be public, and the connection is pinned to those addresses, so a DNS answer
 * that changes between the check and the connect (rebinding) cannot reach this
 * machine or its network.
 *
 * @module @deepseek-ai/dsh-web-fetch-http/destination
 */

import { lookup } from 'node:dns/promises'
import { BlockList, isIP, type LookupFunction } from 'node:net'
import type { LookupAddress } from 'node:dns'
import { WebError } from '@deepseek-ai/dsh-web'
import { classifyTransportFailure } from './transport-failure.ts'

/**
 * Address ranges no anonymous fetch reaches: this host, private and shared networks, and non-unicast space. One list
 * per family: a BlockList also matches an IPv4 address against IPv4-mapped IPv6 rules.
 */
const NON_PUBLIC_V4 = new BlockList()
const NON_PUBLIC_V6 = new BlockList()
for (const [network, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) NON_PUBLIC_V4.addSubnet(network, prefix, 'ipv4')
for (const [network, prefix] of [
  // Unspecified, loopback, IPv4-mapped and -translated, discard, documentation, 6to4, ULA, link-local, site-local, multicast.
  ['::', 128], ['::1', 128], ['::ffff:0:0', 96], ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['100::', 64], ['2001:db8::', 32],
  ['2002::', 16], ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8],
] as const) NON_PUBLIC_V6.addSubnet(network, prefix, 'ipv6')

/**
 * Whether an address is a public unicast address.
 * @param address - an IPv4 or IPv6 literal (IPv6 without brackets).
 * @returns false for loopback, private, link-local, CGNAT, ULA, IPv4-mapped, multicast, unspecified and reserved space.
 */
export function isPublicAddress(address: string): boolean {
  const family = isIP(address)
  if (family === 0) return false
  return family === 4 ? !NON_PUBLIC_V4.check(address, 'ipv4') : !NON_PUBLIC_V6.check(address, 'ipv6')
}

/**
 * Resolve a URL's host and require every address to be public.
 * @param url - the request URL.
 * @param allowNonPublic - accept any address (the provider's `allowPrivateAddresses`).
 * @returns the addresses to connect to.
 * @throws {WebError} `WEB_BLOCKED_URL` when the host is or resolves to a non-public address.
 */
export async function resolveDestination(url: URL, allowNonPublic: boolean): Promise<LookupAddress[]> {
  const host = url.hostname.startsWith('[') ? url.hostname.slice(1, -1) : url.hostname
  let addresses: LookupAddress[]
  const family = isIP(host)
  if (family !== 0) {
    addresses = [{ address: host, family }]
  } else {
    try {
      addresses = await lookup(host, { all: true, verbatim: true })
    } catch (error: unknown) {
      const failure = classifyTransportFailure(error)
      throw new WebError(`web fetch failed: ${failure.message}`, failure.code, { cause: error })
    }
  }
  if (!allowNonPublic) {
    const blocked = addresses.find(entry => !isPublicAddress(entry.address))
    if (blocked !== undefined) {
      throw new WebError(
        `${url.host} is not a public address (${blocked.address}); web_fetch does not reach this computer or its local network`,
        'WEB_BLOCKED_URL',
      )
    }
  }
  return addresses
}

/**
 * Refuse a URL whose host is a non-public address literal or `localhost`, without resolving
 * anything (for a request a proxy resolves).
 * @param url - the request URL.
 * @throws {WebError} `WEB_BLOCKED_URL` for such a host.
 */
export function assertPublicLiteral(url: URL): void {
  const host = url.hostname.startsWith('[') ? url.hostname.slice(1, -1) : url.hostname
  const local = host === 'localhost' || host.endsWith('.localhost')
  if (local || (isIP(host) !== 0 && !isPublicAddress(host))) {
    throw new WebError(`${url.host} is not a public address; web_fetch does not reach this computer or its local network`, 'WEB_BLOCKED_URL')
  }
}

/**
 * A `lookup` that answers only with already-checked addresses, so the socket connects where the check looked.
 * @param addresses - the checked addresses.
 * @returns a `net.connect`-compatible lookup.
 */
export function pinnedLookup(addresses: readonly LookupAddress[]): LookupFunction {
  return (_hostname, options, callback) => {
    const [first] = addresses
    if (first === undefined) { callback(Object.assign(new Error('no address'), { code: 'ENOTFOUND' }), '', 0); return }
    if (options.all === true) callback(null, [...addresses])
    else callback(null, first.address, first.family)
  }
}
