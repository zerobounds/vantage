/**
 * Web permissions of the default session: only the primary application frame may hold any, and only the ones it
 * uses (microphone audio for dictation, sanitized clipboard writes for copy buttons). Every other permission, frame,
 * window and origin is denied, including `openExternal` (external protocol handlers) and notifications.
 */
import { systemPreferences, type Session, type WebContents } from 'electron'

/** Permissions the application frame may hold; everything else is denied. */
const APPLICATION_PERMISSIONS: ReadonlySet<string> = new Set(['media', 'clipboard-sanitized-write'])

function applicationFrame(url: string): boolean {
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'dsh-app:' && parsed.hostname === 'app'
  } catch (_error) { return false /* Invalid frame URLs hold no permission. */ }
}

/**
 * Handle permission checks and requests for the owned application window; others are denied.
 * @param session - application's browser session.
 * @param primary - current primary window contents, absent while no window is open.
 */
export function installMicrophonePermissions(session: Pick<Session, 'setPermissionCheckHandler' | 'setPermissionRequestHandler'>, primary: () => WebContents | undefined): void {
  session.setPermissionCheckHandler((contents, permission, origin, details) => {
    if (!APPLICATION_PERMISSIONS.has(permission)) return false
    if (contents == null || contents !== primary() || !details.isMainFrame || !applicationFrame(origin)) return false
    if (permission !== 'media') return true
    return details.mediaType === 'audio'
      && (process.platform !== 'darwin' || systemPreferences.getMediaAccessStatus('microphone') === 'granted')
  })
  session.setPermissionRequestHandler((contents, permission, callback, details) => {
    const owned = APPLICATION_PERMISSIONS.has(permission) && contents === primary() && details.isMainFrame
      && applicationFrame(details.requestingUrl)
    if (!owned) { callback(false); return }
    if (permission !== 'media') { callback(true); return }
    const audio = 'mediaTypes' in details && details.mediaTypes.length === 1 && details.mediaTypes[0] === 'audio'
    if (!audio) { callback(false); return }
    if (process.platform !== 'darwin') { callback(true); return }
    void systemPreferences.askForMediaAccess('microphone').then(callback, () => { callback(false) })
  })
}
