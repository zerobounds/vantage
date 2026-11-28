/**
 * Where the desktop app looks for updates, and with which keys it checks them. Automatic updates
 * are off by default: no update service is configured, so the application never contacts one.
 *
 * A build turns them on by sealing two values into its manifest at packaging time:
 * `ZB_DESKTOP_UPDATE_URL` (the update service root, HTTPS) becomes `zbDesktopUpdateFeedUrl`, and
 * `ZB_UPDATE_PUBLIC_KEYS` (base64 Ed25519 keys) becomes `zbDesktopUpdatePublicKeys`. Updates are
 * on only when both are present: every feed and every downloaded file is checked against those
 * pinned keys before anything is applied.
 *
 * A packaged build uses only its sealed values; the environment cannot turn updates on, change the
 * service or replace the keys. Development builds (not packaged) read both variables from the
 * environment instead, and may use plain HTTP to a loopback host for local testing.
 */

import { parsePublicKeys } from '@zerobounds/zb/update-feed'

/** Environment variable naming the update service, at packaging time (and at launch in development only). */
export const DESKTOP_UPDATE_FEED_ENV = 'ZB_DESKTOP_UPDATE_URL'

/** Environment variable with the pinned public keys, at packaging time (and at launch in development only). */
export const DESKTOP_UPDATE_KEYS_ENV = 'ZB_UPDATE_PUBLIC_KEYS'

/** Manifest field the packaging step writes from {@link DESKTOP_UPDATE_FEED_ENV}. */
export const DESKTOP_UPDATE_FEED_FIELD = 'zbDesktopUpdateFeedUrl'

/** Manifest field the packaging step writes from {@link DESKTOP_UPDATE_KEYS_ENV}. */
export const DESKTOP_UPDATE_KEYS_FIELD = 'zbDesktopUpdatePublicKeys'

/** Manifest field naming the product in the update service's feeds (the feeds' `product`). */
export const DESKTOP_UPDATE_PRODUCT_FIELD = 'zbUpdateProduct'

/** Product slug used when a manifest does not name one. */
export const DEFAULT_UPDATE_PRODUCT = 'vantage'

/**
 * The product slug the signed feeds must name.
 * @param manifest - parsed application manifest.
 * @returns the sealed slug, or {@link DEFAULT_UPDATE_PRODUCT}.
 */
export function desktopUpdateProduct(manifest: unknown): string {
  const value = typeof manifest === 'object' && manifest !== null ? (manifest as Record<string, unknown>)[DESKTOP_UPDATE_PRODUCT_FIELD] : undefined
  if (value === undefined || value === '') return DEFAULT_UPDATE_PRODUCT
  if (typeof value !== 'string' || !/^[a-z][a-z0-9-]{0,39}$/u.test(value)) throw new Error('desktop update: invalid packaged product name')
  return value
}

/** A resolved update source: the service root and the keys its documents must be signed with. */
export interface DesktopUpdateSource {
  /** Service root with a trailing slash. */
  readonly url: string
  /** Pinned base64 Ed25519 public keys (at least one). */
  readonly publicKeys: readonly string[]
}

/**
 * Validate one service URL: HTTPS, or (development only) plain HTTP to a loopback host.
 * @param value - configured URL.
 * @param allowLoopbackHttp - whether plain HTTP to 127.0.0.1, localhost or [::1] is accepted.
 * @returns the normalized URL with a trailing slash.
 */
export function validateDesktopUpdateFeed(value: string, allowLoopbackHttp = false): string {
  let url: URL
  try { url = new URL(value) } catch { throw new Error('desktop update: the update feed must be an absolute URL') }
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== ''
    || !(url.protocol === 'https:' || (allowLoopbackHttp && loopback && url.protocol === 'http:'))) {
    throw new Error('desktop update: the update feed must be an HTTPS URL without credentials, query, or fragment')
  }
  return url.href.endsWith('/') ? url.href : `${url.href}/`
}

function keysOf(value: unknown): string[] {
  if (Array.isArray(value) && value.every(item => typeof item === 'string')) return parsePublicKeys(value as string[]).map(key => key.toString('base64'))
  if (typeof value === 'string') return parsePublicKeys(value).map(key => key.toString('base64'))
  throw new Error('desktop update: invalid update public keys')
}

/**
 * Resolve the update source for this launch.
 * @param manifest - parsed application manifest.
 * @param env - launch environment (read only when the app is not packaged).
 * @param packaged - whether this is a packaged build (`app.isPackaged`).
 * @returns the source, or undefined when updates are off (the default).
 */
export function resolveDesktopUpdateSource(
  manifest: unknown, env: NodeJS.ProcessEnv = process.env, packaged = true,
): DesktopUpdateSource | undefined {
  let url: string | undefined
  let keys: unknown
  if (packaged) {
    if (typeof manifest !== 'object' || manifest === null) return undefined
    const sealed = (manifest as Record<string, unknown>)[DESKTOP_UPDATE_FEED_FIELD]
    if (sealed === undefined || sealed === null || sealed === '') return undefined
    if (typeof sealed !== 'string') throw new Error('desktop update: invalid packaged update feed')
    url = validateDesktopUpdateFeed(sealed)
    keys = (manifest as Record<string, unknown>)[DESKTOP_UPDATE_KEYS_FIELD] ?? []
  } else {
    const fromEnv = env[DESKTOP_UPDATE_FEED_ENV]?.trim()
    if (fromEnv === undefined || fromEnv === '') return undefined
    url = validateDesktopUpdateFeed(fromEnv, true)
    keys = env[DESKTOP_UPDATE_KEYS_ENV] ?? ''
  }
  const publicKeys = keysOf(keys)
  // Updates without signature verification are never enabled.
  if (publicKeys.length === 0) throw new Error('desktop update: an update feed is configured without pinned public keys')
  return { url, publicKeys }
}
