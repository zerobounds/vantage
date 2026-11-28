/**
 * Where Zerobounds Harness looks for updates. Automatic updates are off by
 * default: no feed is configured, so the application never contacts an update
 * server. A build can seal a generic electron-updater feed into its manifest
 * (`ZB_DESKTOP_UPDATE_URL` at packaging time becomes `zbDesktopUpdateFeedUrl`),
 * and `ZB_DESKTOP_UPDATE_URL` in the environment overrides it at launch. An
 * empty value means updates stay off.
 */

/** Environment variable naming the update feed, at packaging time and at launch. */
export const DESKTOP_UPDATE_FEED_ENV = 'ZB_DESKTOP_UPDATE_URL'

/** Manifest field the packaging step writes from {@link DESKTOP_UPDATE_FEED_ENV}. */
export const DESKTOP_UPDATE_FEED_FIELD = 'zbDesktopUpdateFeedUrl'

/**
 * Validate one feed URL: HTTPS, or plain HTTP to a loopback host for local testing.
 * @param value - configured URL.
 * @returns the normalized URL with a trailing slash.
 */
export function validateDesktopUpdateFeed(value: string): string {
  let url: URL
  try { url = new URL(value) } catch { throw new Error('desktop update: the update feed must be an absolute URL') }
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== ''
    || !(url.protocol === 'https:' || (loopback && url.protocol === 'http:'))) {
    throw new Error('desktop update: the update feed must be an HTTPS URL without credentials, query, or fragment')
  }
  return url.href.endsWith('/') ? url.href : `${url.href}/`
}

/**
 * Resolve the update feed for this launch.
 * @param manifest - parsed application manifest.
 * @param env - launch environment.
 * @returns the feed URL, or undefined when updates are off (the default).
 */
export function resolveDesktopUpdateFeed(manifest: unknown, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const fromEnv = env[DESKTOP_UPDATE_FEED_ENV]?.trim()
  if (fromEnv !== undefined && fromEnv !== '') return validateDesktopUpdateFeed(fromEnv)
  if (typeof manifest !== 'object' || manifest === null || !(DESKTOP_UPDATE_FEED_FIELD in manifest)) return undefined
  const sealed = (manifest as Record<string, unknown>)[DESKTOP_UPDATE_FEED_FIELD]
  if (sealed === undefined || sealed === null || sealed === '') return undefined
  if (typeof sealed !== 'string') throw new Error('desktop update: invalid packaged update feed')
  return validateDesktopUpdateFeed(sealed)
}
