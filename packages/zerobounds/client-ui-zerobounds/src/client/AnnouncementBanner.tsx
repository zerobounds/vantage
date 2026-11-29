/**
 * Site announcements at the top of the main area, as chat.zerobounds.org shows
 * them: centred text with a caution triangle (warning, amber) or an info icon,
 * an optional link that opens in the system browser, and a dismiss button.
 */
import { IconCloseOutlineRegular, IconInfoOutlineRegular, IconWarningTriangleOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import type { SnapshotSelectorHook } from '@deepseek-ai/dsh-client-ui-slots'
import type { ZeroboundsAnnouncement } from '@deepseek-ai/dsh-zerobounds/types'
import { bannerLink, type AnnouncementsController } from './announcements.ts'
import css from './AnnouncementBanner.module.css'

/** Hooks and actions the registration supplies. */
export interface AnnouncementBannerProps {
  announcements: AnnouncementsController
  useZbAnnouncements: SnapshotSelectorHook<readonly ZeroboundsAnnouncement[]>
  /** Opens an http(s) link in a new tab, or the system browser on Desktop. */
  openLink: (url: string) => void
}

/**
 * Render the live announcements.
 * @param props - see {@link AnnouncementBannerProps}.
 * @returns one strip per announcement, or nothing.
 */
export function AnnouncementBanner({ announcements, useZbAnnouncements, openLink }: AnnouncementBannerProps) {
  const visible = useZbAnnouncements(value => value)
  if (visible.length === 0) return null
  return (
    <>
      {visible.map(entry => <Strip key={entry.id} entry={entry} onDismiss={() => { announcements.dismiss(entry) }} openLink={openLink} />)}
    </>
  )
}

function Strip({ entry, onDismiss, openLink }: { entry: ZeroboundsAnnouncement; onDismiss: () => void; openLink: (url: string) => void }) {
  const warn = entry.tone === 'warning'
  const url = entry.link === null ? null : bannerLink(entry.link.url)
  return (
    <div role="region" aria-label={warn ? 'Warning' : 'Announcement'} className={css.banner} data-tone={entry.tone} data-zerobounds-announcement={entry.id}>
      <div className={css.inner}>
        <p className={css.text}>
          <span className={css.icon} aria-hidden="true">
            {warn ? <IconWarningTriangleOutlineRegular size={14} /> : <IconInfoOutlineRegular size={14} />}
          </span>
          <span className={css.message}>
            <span className={css.srOnly}>{warn ? 'Warning: ' : 'Announcement: '}</span>
            {entry.message}
            {url !== null && entry.link !== null && (
              <>
                {' '}
                <a
                  href={url} className={css.link} target="_blank" rel="noopener noreferrer"
                  onClick={(event) => { event.preventDefault(); openLink(url) }}
                >
                  {entry.link.label || new URL(url).host}
                  <span aria-hidden="true"> →</span>
                  <span className={css.srOnly}> (opens in your browser)</span>
                </a>
              </>
            )}
          </span>
        </p>
        <button type="button" className={css.close} aria-label={warn ? 'Dismiss warning' : 'Dismiss announcement'} title="Dismiss" onClick={onDismiss}>
          <IconCloseOutlineRegular size={13} />
        </button>
      </div>
    </div>
  )
}
