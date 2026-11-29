/**
 * Site announcements from `GET {base}/announcements`: at most one warning and
 * one info, shown as a banner in the Web UI and Desktop app and, for a live
 * warning, as one line on stderr. The request is anonymous (no key, no
 * identifiers), times out after 5 s, never blocks startup, and repeats every
 * 5 minutes plus on window focus at most once a minute. Server text and links
 * are untrusted: messages are stripped of control characters and escape
 * sequences and capped, and only `https:` links survive.
 * @module @deepseek-ai/dsh-zerobounds/announcements
 */

import type { Context } from '@deepseek-ai/cordis'
import { launchEnvironmentOf } from '@deepseek-ai/dsh-launch-environment'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { DEFAULT_BASE_URL, normalizeBaseURL } from './api.ts'
import type { ZeroboundsAnnouncement } from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    zbAnnouncements: AnnouncementsService
  }
}

/** Longest message kept, in characters. */
export const MAX_MESSAGE = 240
const MAX_LABEL = 60
/** A fetch is abandoned after this long. */
export const FETCH_TIMEOUT_MS = 5000
/** Refresh period while the app runs. */
export const REFRESH_MS = 5 * 60_000
/** On-demand refreshes (window focus) are at most this frequent. */
export const MIN_REFRESH_MS = 60_000

/** CSI, OSC, DCS/SOS/PM/APC strings and two-byte ESC sequences, in their 7-bit and 8-bit forms. */
const ESCAPE_SEQUENCE = new RegExp([
  String.raw`(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]?`,
  String.raw`(?:\u001b[\]PX^_]|[\u0090\u0098\u009d\u009e\u009f])[^\u0007\u001b\u009c]*(?:\u0007|\u001b\\|\u009c)?`,
  String.raw`\u001b[ -~]?`,
].join('|'), 'gu')

/** C0 and C1 controls, DEL, and the Unicode bidirectional overrides and isolates. */
const CONTROL = /[\u0000-\u001f\u007f-\u009f‪-‮⁦-⁩]/gu

/**
 * One line of server text made safe to show and to print: escape sequences
 * and control characters removed, whitespace collapsed, length capped.
 * Mirrors `terminalSafe` of the security fixes.
 * @param text - untrusted text.
 * @param max - longest result in characters.
 * @returns the cleaned text.
 */
export function cleanServerText(text: string, max: number): string {
  const line = text.replace(ESCAPE_SEQUENCE, '').replace(/[\t\n\r]+/gu, ' ').replace(CONTROL, '').replace(/\s+/gu, ' ').trim()
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line
}

/**
 * A link the app may open: absolute `https:` only, without credentials.
 * @param url - untrusted URL.
 * @returns the normalized URL, or null when it may not be opened.
 */
export function safeLink(url: unknown): string | null {
  if (typeof url !== 'string' || url.length > 2048) return null
  let parsed: URL
  try {
    parsed = new URL(url.trim())
  } catch (_notAUrl) {
    return null
  }
  if (parsed.protocol !== 'https:' || parsed.username !== '' || parsed.password !== '' || parsed.hostname === '') return null
  return parsed.href
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? Object.fromEntries(Object.entries(value)) : null
}

/**
 * Read an `/announcements` response: at most one warning and one info,
 * warning first; malformed entries are dropped.
 * @param body - the parsed JSON body.
 * @returns the announcements to show.
 */
export function parseAnnouncements(body: unknown): ZeroboundsAnnouncement[] {
  const data = record(body)?.data
  if (!Array.isArray(data)) return []
  const found: Partial<Record<'warning' | 'info', ZeroboundsAnnouncement>> = {}
  for (const entry of data) {
    const item = record(entry)
    if (item === null) continue
    const { id, tone } = item
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 0) continue
    if (tone !== 'warning' && tone !== 'info') continue
    if (found[tone] !== undefined || typeof item.message !== 'string') continue
    const message = cleanServerText(item.message, MAX_MESSAGE)
    if (message === '') continue
    const link = record(item.link)
    const url = safeLink(link?.url)
    let label = typeof link?.label === 'string' ? cleanServerText(link.label, MAX_LABEL) : ''
    if (url !== null && label === '') label = new URL(url).host
    found[tone] = { id, tone, message, link: url === null ? null : { url, label } }
  }
  return [found.warning, found.info].filter((entry): entry is ZeroboundsAnnouncement => entry !== undefined)
}

/**
 * One stderr line for a terminal: the cleaned message and its link.
 * @param announcement - a parsed announcement.
 * @returns e.g. `zb: ⚠ Maintenance tonight (https://status.example)`.
 */
export function announcementLine(announcement: ZeroboundsAnnouncement): string {
  const mark = announcement.tone === 'warning' ? '⚠' : 'ℹ'
  return `zb: ${mark} ${announcement.message}${announcement.link === null ? '' : ` (${announcement.link.url})`}`
}

/** Configuration the announcements read. */
export interface AnnouncementsConfig {
  /** API root; empty uses `$ZEROBOUNDS_BASE_URL`, then the default. */
  readonly baseURL: string
  /** Which live announcements to print to stderr when they first arrive. */
  readonly announcementsLine: 'off' | 'warnings' | 'all'
  /**
   * The origin the stored key belongs to, when one is stored. Announcements are not read from any other origin:
   * a base URL pointing somewhere else would otherwise make this computer call a stranger's host on a timer.
   */
  readonly keyOrigin?: () => Promise<string | undefined>
}

/** Site announcements and the `zbAnnouncements` Remote namespace. */
export class AnnouncementsService extends TypertRemoteService {
  private current: ZeroboundsAnnouncement[] = []
  private fetchedAt = 0
  private inflight: Promise<ZeroboundsAnnouncement[]> | undefined
  private readonly printed = new Set<number>()

  /**
   * @param ctx - Host context.
   * @param config - base URL and stderr policy.
   */
  constructor(ctx: Context, private readonly config: AnnouncementsConfig) {
    super(ctx, 'zbAnnouncements')
    ctx.effect(() => {
      // The first read starts after startup and never delays it.
      const first = setTimeout(() => { void this.refresh(true) }, 0)
      const timer = setInterval(() => { void this.refresh(true) }, REFRESH_MS)
      timer.unref()
      return () => { clearTimeout(first); clearInterval(timer) }
    }, 'zerobounds: announcements refresh')
  }

  private url(): string {
    let fromEnv: string | undefined
    // Only the real environment and the user's own env, never a project `.env`: an untrusted base URL would otherwise
    // make this poll an attacker's host. The same restriction guards the stored key in index.ts.
    try { fromEnv = launchEnvironmentOf(this.ctx).getFrom('ZEROBOUNDS_BASE_URL', ['process', 'user-env'])?.value } catch (_noEnvironment) { fromEnv = undefined }
    return `${normalizeBaseURL(this.config.baseURL || fromEnv || DEFAULT_BASE_URL)}/announcements`
  }

  /**
   * Whether announcements may be read from this URL: only the site the stored key belongs to, or anywhere when no
   * key is stored yet (nothing to put at risk, and the sign-in screen shows the site's notices).
   * @param url - the announcements URL about to be read.
   * @returns true when reading it is allowed.
   */
  private async ownSite(url: string): Promise<boolean> {
    if (this.config.keyOrigin === undefined) return true
    let bound: string | undefined
    try { bound = await this.config.keyOrigin() } catch (_unreadable) { return false }
    if (bound === undefined || bound.trim() === '') return true
    try { return new URL(bound).origin === new URL(url).origin } catch (_invalid) { return false }
  }

  /**
   * Re-read the announcements when the last read is old enough.
   * @param scheduled - a periodic read, which ignores the on-demand minimum interval.
   * @returns the current announcements; a failed read keeps the previous ones.
   */
  async refresh(scheduled: boolean = false): Promise<ZeroboundsAnnouncement[]> {
    if (this.inflight !== undefined) return this.inflight
    if (!scheduled && Date.now() - this.fetchedAt < MIN_REFRESH_MS) return this.current
    this.inflight ??= (async () => {
      this.fetchedAt = Date.now()
      try {
        const url = this.url()
        if (!(await this.ownSite(url))) return this.current
        const response = await fetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })
        if (response.ok) {
          this.current = parseAnnouncements(await response.json())
          this.print()
        }
      } catch (_unreachable) {
        // Offline or slow: keep showing what was read last.
      }
      return this.current
    })().finally(() => { this.inflight = undefined })
    return this.inflight
  }

  private print(): void {
    if (this.config.announcementsLine === 'off') return
    for (const announcement of this.current) {
      if (this.printed.has(announcement.id)) continue
      if (announcement.tone === 'info' && this.config.announcementsLine !== 'all') continue
      this.printed.add(announcement.id)
      process.stderr.write(`${announcementLine(announcement)}\n`)
    }
  }

  /**
   * The live announcements for the banner, read again first when the last read
   * is over a minute old (window focus).
   * @returns at most one warning and one info, warning first.
   */
  @Remote
  async list(): Promise<ZeroboundsAnnouncement[]> {
    return this.refresh(false)
  }
}
