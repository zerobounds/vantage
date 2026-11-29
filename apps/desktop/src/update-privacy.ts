/**
 * What desktop update requests send: a User-Agent that names the product and version
 * (`<product>-desktop/<version>`, so the update service can count desktop checks and downloads), and
 * nothing that identifies the install or the person.
 *
 * electron-updater otherwise sends `x-user-staging-id`, a random UUID it creates once in userData
 * (`.updaterId`) and keeps forever, which makes every check and download from one install linkable,
 * and Chromium adds `Accept-Language`. Staged rollouts here are decided locally from the signed feed
 * (update-verification.ts), and the pinned metadata the app reads has no `stagingPercentage`, so
 * nothing needs the staging id: it is replaced by the zero UUID without touching the disk, and the
 * updater's session strips `Accept-Language`. The signed-feed request runs through the same session.
 */

/** The staging id every install sends: constant, so it identifies nothing. */
export const ZERO_STAGING_ID = '00000000-0000-0000-0000-000000000000'

/** electron-updater's network session partition (electronHttpExecutor NET_SESSION_NAME). */
export const UPDATE_SESSION_PARTITION = 'electron-updater'

/**
 * User-Agent of every desktop update request.
 * @param product - update product slug (sealed `zbUpdateProduct`, from scripts/release/product.json).
 * @param version - installed version.
 * @returns e.g. `vantage-desktop/1.2.0`.
 */
export function desktopUpdateUserAgent(product: string, version: string): string {
  return `${product}-desktop/${version}`
}

/** The part of electron-updater's AppUpdater this module changes. */
export interface PrivateUpdater {
  requestHeaders: Record<string, string> | null
}

/**
 * Pin electron-updater's own headers and replace its persistent staging id.
 * @param updater - the AppUpdater.
 * @param userAgent - see {@link desktopUpdateUserAgent}.
 */
export function applyUpdaterPrivacy(updater: PrivateUpdater, userAgent: string): void {
  // requestHeaders are merged over electron-updater's own (including x-user-staging-id) on every request.
  updater.requestHeaders = { 'User-Agent': userAgent, 'x-user-staging-id': ZERO_STAGING_ID }
  // The lazy value would read or create userData/.updaterId; this one never touches the disk.
  Object.defineProperty(updater, 'stagingUserIdPromise', { value: { value: Promise.resolve(ZERO_STAGING_ID), hasValue: true }, configurable: true, writable: true })
}

/**
 * The headers an update request leaves with: no Accept-Language, the product User-Agent, the zero staging id.
 * @param headers - headers Chromium is about to send.
 * @param userAgent - see {@link desktopUpdateUserAgent}.
 * @returns the reduced headers.
 */
export function minimalUpdateHeaders(headers: Readonly<Record<string, string>>, userAgent: string): Record<string, string> {
  const result: Record<string, string> = {}
  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase()
    if (lower === 'accept-language' || lower === 'user-agent' || lower === 'x-user-staging-id') continue
    result[name] = value
  }
  result['User-Agent'] = userAgent
  if (Object.keys(headers).some(name => name.toLowerCase() === 'x-user-staging-id')) result['x-user-staging-id'] = ZERO_STAGING_ID
  return result
}

/** Request headers as Electron's webRequest passes them. */
export interface HeaderDetails { requestHeaders: Record<string, string> }

/** The part of an Electron session this module uses. */
export interface UpdateSession {
  readonly webRequest: {
    onBeforeSendHeaders(listener: (details: HeaderDetails, callback: (response: HeaderDetails) => void) => void): void
  }
  setUserAgent(userAgent: string, acceptLanguages?: string): void
}

/**
 * Reduce every request of the updater's session to {@link minimalUpdateHeaders}.
 * @param session - `session.fromPartition(UPDATE_SESSION_PARTITION, { cache: false })`.
 * @param userAgent - see {@link desktopUpdateUserAgent}.
 */
export function restrictUpdateSession(session: UpdateSession, userAgent: string): void {
  session.setUserAgent(userAgent)
  session.webRequest.onBeforeSendHeaders((details, callback) => {
    callback({ requestHeaders: minimalUpdateHeaders(details.requestHeaders, userAgent) })
  })
}
