/**
 * Browser-side site announcements: the Host's list (`zbAnnouncements`
 * Remote namespace), re-read every 5 minutes and on window focus at most once
 * a minute, minus what the person dismissed. A dismissed info stays dismissed
 * (its id is kept in local storage); a dismissed warning comes back at the
 * next app start while it is still live. A changed message gets a new id from
 * the server, so it shows again.
 */
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { ZeroboundsAnnouncement } from '@deepseek-ai/dsh-zerobounds/types'
import type { RemoteResult } from './controller.ts'

/** The `zbAnnouncements` Remote namespace, as far as this plugin uses it. */
export interface AnnouncementsRemote {
  list(): Promise<RemoteResult<ZeroboundsAnnouncement[]>>
}

/** Local-storage key of dismissed info ids. */
export const DISMISSED_KEY = 'zb.announcements.dismissed'
const MAX_REMEMBERED = 50
/** Focus refreshes are at most this frequent. */
export const FOCUS_MIN_MS = 60_000

/** The part of `Storage` the dismissals use. */
export type DismissalStorage = Pick<Storage, 'getItem' | 'setItem'>

/**
 * A link the banner may open: absolute `https:` only, without credentials.
 * The Host filters too; the page does not rely on it.
 * @param url - the link from the Host.
 * @returns the URL, or null when it may not be opened.
 */
export function bannerLink(url: string): string | null {
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'https:' && parsed.username === '' && parsed.password === '' && parsed.hostname !== '' ? parsed.href : null
  } catch (_notAUrl) {
    return null
  }
}

/**
 * Read the dismissed info ids.
 * @param storage - local storage, or null where there is none.
 * @returns the ids, newest last.
 */
export function readDismissed(storage: DismissalStorage | null): number[] {
  try {
    const parsed: unknown = JSON.parse(storage?.getItem(DISMISSED_KEY) ?? '[]')
    return Array.isArray(parsed) ? parsed.filter((id): id is number => Number.isSafeInteger(id)) : []
  } catch (_unreadable) {
    return []
  }
}

/** Announcements state and actions for the banner. */
export class AnnouncementsController {
  /** What the banner shows: at most one warning and one info, warning first. */
  readonly visible = createSnapshotStore<readonly ZeroboundsAnnouncement[]>([])
  private live: readonly ZeroboundsAnnouncement[] = []
  /** Warnings dismissed since this app started. */
  private readonly dismissedWarnings = new Set<number>()
  private lastRead = 0

  /**
   * @param remote - the `zbAnnouncements` Remote namespace.
   * @param storage - local storage for dismissed info ids, or null.
   * @param now - clock, replaceable in tests.
   */
  constructor(
    private readonly remote: AnnouncementsRemote,
    private readonly storage: DismissalStorage | null,
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * Read the live announcements from the Host.
   * @param fromFocus - a window-focus read, skipped when the last read is under a minute old.
   * @returns when the read settled; a failed read keeps the banner as it is.
   */
  async refresh(fromFocus = false): Promise<void> {
    if (fromFocus && this.now() - this.lastRead < FOCUS_MIN_MS) return
    this.lastRead = this.now()
    try {
      const result = await this.remote.list()
      if (!result.ok) return
      this.live = result.value
      this.update()
    } catch (_transport) {
      // Keep showing what was read last.
    }
  }

  /**
   * Hide one announcement: an info for good, a warning until the next app start.
   * @param announcement - the shown announcement.
   */
  dismiss(announcement: ZeroboundsAnnouncement): void {
    if (announcement.tone === 'warning') {
      this.dismissedWarnings.add(announcement.id)
    } else {
      const ids = [...new Set([...readDismissed(this.storage), announcement.id])].slice(-MAX_REMEMBERED)
      try {
        this.storage?.setItem(DISMISSED_KEY, JSON.stringify(ids))
      } catch (_storageFull) {
        // Private browsing or a full store: the dismissal lasts until reload.
        this.dismissedWarnings.add(announcement.id)
      }
    }
    this.update()
  }

  private update(): void {
    const dismissed = new Set(readDismissed(this.storage))
    const hidden = (entry: ZeroboundsAnnouncement): boolean => this.dismissedWarnings.has(entry.id) || (entry.tone === 'info' && dismissed.has(entry.id))
    this.visible.set(this.live.filter(entry => !hidden(entry)))
  }
}
