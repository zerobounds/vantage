/** Display helpers for the account page, in the chat site's wording ("62% left", "resets in 3h 59m"). */
import type { ZeroboundsAccount, ZeroboundsUsageWindow } from '@deepseek-ai/dsh-zerobounds/types'

/**
 * Compact token counts: 870K, 1.2M, 5M.
 * @param value - weighted tokens.
 * @returns the short form.
 */
export function formatTokens(value: number): string {
  const abs = Math.abs(value)
  const scaled = (n: number, unit: string) => `${Number.isInteger(n) ? n : n.toFixed(n < 10 ? 1 : 0).replace(/\.0$/u, '')}${unit}`
  if (abs >= 1_000_000) return scaled(Math.round(value / 100_000) / 10, 'M')
  if (abs >= 1_000) return scaled(Math.round(value / 100) / 10, 'K')
  return String(Math.round(value))
}

/**
 * Percent of a window still left, 0–100.
 * @param window - a usage window with a limit.
 * @returns whole percent left, or null without a limit.
 */
export function leftPercent(window: ZeroboundsUsageWindow): number | null {
  if (window.limit === null || window.percentUsed === null) return null
  return Math.max(0, Math.min(100, Math.round(100 - window.percentUsed)))
}

/**
 * Time until an ISO instant: "3h 59m", "4d 23h", "12m", "under a minute".
 * @param iso - the instant.
 * @param now - the current time, for tests.
 * @returns the remaining time, or null when it has passed or is unknown.
 */
export function untilLabel(iso: string | null, now = Date.now()): string | null {
  if (iso === null) return null
  const ms = Date.parse(iso) - now
  if (!Number.isFinite(ms) || ms <= 0) return null
  const minutes = Math.floor(ms / 60_000)
  if (minutes < 1) return 'under a minute'
  const days = Math.floor(minutes / 1440)
  const hours = Math.floor((minutes % 1440) / 60)
  const rest = minutes % 60
  if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`
  if (hours > 0) return rest > 0 ? `${hours}h ${rest}m` : `${hours}h`
  return `${rest}m`
}

/**
 * A calendar date in the reader's locale, e.g. "Nov 28, 2027".
 * @param iso - the instant.
 * @returns the date, or null when unreadable.
 */
export function dateLabel(iso: string | null): string | null {
  if (iso === null) return null
  const date = new Date(iso)
  return Number.isNaN(date.getTime()) ? null : date.toLocaleDateString(undefined, { dateStyle: 'medium' })
}

/**
 * The account's initials for the avatar, as the chat site draws them: first and last word of the name, else of the email's local part.
 * @param account - the signed-in account.
 * @returns one or two capital letters.
 */
export function initials(account: ZeroboundsAccount): string {
  const words = (account.name?.trim() || account.email.split('@')[0] || '').split(/[\s._-]+/u).filter(Boolean)
  const first = words[0]?.[0] ?? '?'
  const last = words.length > 1 ? words.at(-1)?.[0] ?? '' : ''
  return (first + last).toUpperCase()
}

/**
 * Period of a key cap in words: "today", "this week", "this month".
 * @param period - the cap's period (`day`, `week`, `month`).
 * @returns the phrase.
 */
export function periodLabel(period: string): string {
  if (period === 'day') return 'today'
  if (period === 'week') return 'this week'
  if (period === 'month') return 'this month'
  return `per ${period}`
}

/**
 * The per-reply backend label: who answered, in plain words.
 * @param servedBy - the reply's `X-ZB-Served-By` value.
 * @returns the label text and whether it is the GPU-to-Tinker fallback.
 */
export function replyBackendLabel(servedBy: string): { text: string; fallback: boolean } {
  if (servedBy === 'tinker:fallback') return { text: 'Answered on Tinker (GPUs unavailable)', fallback: true }
  if (servedBy === 'gpu' || servedBy.startsWith('gpu:')) return { text: 'GPU', fallback: false }
  if (servedBy === 'tinker' || servedBy.startsWith('tinker:')) return { text: 'Tinker', fallback: false }
  return { text: servedBy, fallback: false }
}
