/**
 * Pure text formatting for Zerobounds usage: the compact status line, the full
 * `/usage` report, durations until reset, and warning levels. Browser-safe (no
 * Node imports) so the Web client renders the same wording as the CLI.
 * @module @deepseek-ai/dsh-zerobounds/format
 */

import type { ZeroboundsSessionMeter, ZeroboundsTurnUsage, ZeroboundsUsageLevel, ZeroboundsUsageSnapshot, ZeroboundsUsageWindow } from './types.ts'

/** Default warning thresholds in percent used: warn, then critical. */
export const DEFAULT_THRESHOLDS: readonly [number, number] = [80, 95]

/**
 * Compact time until an ISO instant: `4h 38m`, `3d 2h`, `12m`, `<1m`.
 * @param iso - target time.
 * @param now - current time in ms.
 * @returns the duration label, or null when the time is unknown.
 */
export function untilLabel(iso: string | null, now: number = Date.now()): string | null {
  if (iso === null) return null
  const at = Date.parse(iso)
  if (!Number.isFinite(at)) return null
  const minutes = Math.max(0, Math.round((at - now) / 60_000))
  if (minutes < 1) return '<1m'
  const days = Math.floor(minutes / 1440)
  const hours = Math.floor((minutes % 1440) / 60)
  const mins = minutes % 60
  if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`
  if (hours > 0) return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`
  return `${mins}m`
}

/**
 * UTC clock label for an ISO instant, e.g. `Thu 27 Nov 18:41 UTC`.
 * @param iso - target time.
 * @returns the label, or null when unknown.
 */
export function utcLabel(iso: string | null): string | null {
  if (iso === null) return null
  const at = new Date(iso)
  if (!Number.isFinite(at.getTime())) return null
  const day = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][at.getUTCDay()]
  const month = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][at.getUTCMonth()]
  const hh = String(at.getUTCHours()).padStart(2, '0')
  const mm = String(at.getUTCMinutes()).padStart(2, '0')
  return `${day} ${at.getUTCDate()} ${month} ${hh}:${mm} UTC`
}

const grouped = (n: number): string => Math.round(n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',')

/**
 * Percent text without trailing `.0`: `41.3%`, `80%`.
 * @param value - percent value.
 * @returns the label.
 */
export function percentLabel(value: number): string {
  const rounded = Math.round(value * 10) / 10
  return `${Number.isInteger(rounded) ? rounded.toFixed(0) : rounded.toFixed(1)}%`
}

/**
 * Warning level of one percent value under the thresholds.
 * @param percent - percent used.
 * @param thresholds - warn and critical thresholds.
 * @returns the level.
 */
export function levelOf(percent: number | null, thresholds: readonly [number, number] = DEFAULT_THRESHOLDS): ZeroboundsUsageLevel {
  if (percent === null) return 'ok'
  if (percent >= 100) return 'exhausted'
  if (percent >= thresholds[1]) return 'critical'
  if (percent >= thresholds[0]) return 'warn'
  return 'ok'
}

const LEVEL_RANK: Record<ZeroboundsUsageLevel, number> = { ok: 0, warn: 1, critical: 2, exhausted: 3 }

/**
 * The more severe of two levels.
 * @param a - first level.
 * @param b - second level.
 * @returns the higher level.
 */
export function maxLevel(a: ZeroboundsUsageLevel, b: ZeroboundsUsageLevel): ZeroboundsUsageLevel {
  return LEVEL_RANK[a] >= LEVEL_RANK[b] ? a : b
}

/**
 * Rank of a level, for crossing detection.
 * @param level - the level.
 * @returns 0 (ok) to 3 (exhausted).
 */
export function levelRank(level: ZeroboundsUsageLevel): number {
  return LEVEL_RANK[level]
}

type Named = readonly [label: string, window: ZeroboundsUsageWindow | null]

function namedWindows(snapshot: Pick<ZeroboundsUsageSnapshot, 'session' | 'weekly' | 'apiKey'>): Named[] {
  return [['5-hour', snapshot.session], ['weekly', snapshot.weekly], ['key', snapshot.apiKey]]
}

/**
 * Overall level and warning sentence for a snapshot's windows.
 * @param snapshot - the windows to judge.
 * @param thresholds - warn and critical thresholds.
 * @param now - current time in ms.
 * @returns the tightest window's level and a warning (null at `ok`).
 */
export function judge(
  snapshot: Pick<ZeroboundsUsageSnapshot, 'session' | 'weekly' | 'apiKey'>,
  thresholds: readonly [number, number] = DEFAULT_THRESHOLDS,
  now: number = Date.now(),
): { level: ZeroboundsUsageLevel; warning: string | null } {
  let worst: { level: ZeroboundsUsageLevel; label: string; window: ZeroboundsUsageWindow } | undefined
  for (const [label, window] of namedWindows(snapshot)) {
    if (window === null || window.percentUsed === null) continue
    const level = levelOf(window.percentUsed, thresholds)
    if (worst === undefined || levelRank(level) > levelRank(worst.level)
      || (level === worst.level && (window.percentUsed ?? 0) > (worst.window.percentUsed ?? 0))) {
      worst = { level, label, window }
    }
  }
  if (worst === undefined || worst.level === 'ok') return { level: 'ok', warning: null }
  const until = untilLabel(worst.window.resetsAt, now)
  const resets = until === null ? '' : `; resets in ${until}`
  const name = worst.label === 'key' ? "this API key's cap" : `your ${worst.label} limit`
  const sentence = worst.level === 'exhausted'
    ? `You've used all of ${name}${resets}.`
    : `You've used ${percentLabel(worst.window.percentUsed ?? 0)} of ${name}${resets}.`
  return { level: worst.level, warning: sentence }
}

/**
 * The compact one-line status, e.g. `zb · 5h 41% (4h 38m) · week 37% (3d 2h) · key 26%`.
 * @param snapshot - current snapshot fields.
 * @param now - current time in ms.
 * @returns one line without a trailing newline.
 */
export function statusLine(
  snapshot: Pick<ZeroboundsUsageSnapshot, 'configured' | 'unlimited' | 'session' | 'weekly' | 'apiKey' | 'error' | 'updatedAt'>,
  now: number = Date.now(),
): string {
  if (!snapshot.configured) return 'zb · not signed in (run zb login or set ZEROBOUNDS_API_KEY)'
  const parts = ['zb']
  const piece = (label: string, window: ZeroboundsUsageWindow | null): void => {
    if (window === null || window.percentUsed === null) return
    const until = untilLabel(window.resetsAt, now)
    parts.push(`${label} ${percentLabel(window.percentUsed)}${until === null ? '' : ` (${until})`}`)
  }
  piece('5h', snapshot.session)
  piece('week', snapshot.weekly)
  if (snapshot.apiKey !== null && snapshot.apiKey.percentUsed !== null) parts.push(`key ${percentLabel(snapshot.apiKey.percentUsed)}`)
  if (parts.length === 1) parts.push(snapshot.unlimited ? 'unlimited' : snapshot.updatedAt === null ? 'usage not loaded yet' : 'no limits')
  if (snapshot.error !== null && snapshot.updatedAt === null) parts.push('usage unavailable')
  return parts.join(' · ')
}

/**
 * Per-call token line, e.g. `tokens · 812 in · 164 out · 976 total (calamari-soft-cupcake)`.
 * @param turn - last call usage.
 * @returns one line.
 */
export function turnLine(turn: ZeroboundsTurnUsage): string {
  return `tokens · ${grouped(turn.promptTokens)} in · ${grouped(turn.completionTokens)} out · ${grouped(turn.totalTokens)} total`
    + `${turn.estimated ? ' (estimated)' : ''} · ${turn.model}`
}

function reportRow(label: string, window: ZeroboundsUsageWindow | null, per: string, now: number): string {
  const name = label.padEnd(15)
  if (window === null) return `  ${name}no limit`
  if (window.limit === null) return `  ${name}${window.used === null ? '' : `${grouped(window.used)} tokens used, `}no limit`
  const amount = `${grouped(window.used ?? 0)} / ${grouped(window.limit)} tokens${per}`
  const percent = window.percentUsed === null ? '' : percentLabel(window.percentUsed)
  const until = untilLabel(window.resetsAt, now)
  const at = utcLabel(window.resetsAt)
  const resets = until === null ? 'not started (your next request starts it)' : `resets in ${until} (${at})`
  return `  ${name}${amount.padEnd(36)}${percent.padEnd(8)}${resets}`
}

/**
 * The full `/usage` report.
 * @param snapshot - current snapshot.
 * @param now - current time in ms.
 * @returns multi-line text without a trailing newline.
 */
export function usageReport(snapshot: ZeroboundsUsageSnapshot, now: number = Date.now()): string {
  if (!snapshot.configured) {
    return 'Zerobounds: no API key configured.\nRun `zb login`, or set ZEROBOUNDS_API_KEY, then try /usage again.'
  }
  const lines = [`Zerobounds usage (${snapshot.origin}${snapshot.setBy === null ? '' : `, limits: ${snapshot.setBy}`})`]
  if (snapshot.error !== null) lines.push(`  ! ${snapshot.error}`)
  if (snapshot.unlimited) lines.push('  Account        unlimited')
  else {
    lines.push(reportRow('5-hour window', snapshot.session, '', now))
    lines.push(reportRow('Weekly', snapshot.weekly, '', now))
  }
  lines.push(snapshot.apiKey === null
    ? '  This API key   no cap of its own'
    : reportRow('This API key', snapshot.apiKey, ` per ${snapshot.apiKey.period}`, now))
  if (snapshot.resetCredits !== null) {
    lines.push(`  Banked resets  ${snapshot.resetCredits}${snapshot.resetCredits > 0 ? '  (run /usage-reset to spend one)' : ''}`)
  }
  if (snapshot.lastTurn !== null) {
    const t = snapshot.lastTurn
    lines.push(`  Last call      ${grouped(t.promptTokens)} prompt + ${grouped(t.completionTokens)} completion = ${grouped(t.totalTokens)} tokens${t.estimated ? ' (estimated)' : ''} (${t.model})`)
  }
  if (snapshot.warning !== null) lines.push(`  Warning        ${snapshot.warning}`)
  lines.push('  Tokens are prompt plus reply, multiplied by the model\'s usage weight.')
  return lines.join('\n')
}

/**
 * Compact token count: `950`, `12K`, `1.2M`.
 * @param n - tokens.
 * @returns the label.
 */
export function compactTokens(n: number): string {
  if (n < 1000) return String(Math.round(n))
  if (n < 1_000_000) return `${Math.round(n / 100) / 10}K`.replace(/\.0K$/u, 'K')
  return `${Math.round(n / 100_000) / 10}M`.replace(/\.0M$/u, 'M')
}

/**
 * Short name of a backend from `X-ZB-Served-By`.
 * @param servedBy - e.g. `gpu:dedicated`, `tinker`, `tinker:fallback`.
 * @returns `GPU`, `Tinker`, or the raw value.
 */
export function backendName(servedBy: string): string {
  if (servedBy === 'gpu' || servedBy.startsWith('gpu:')) return 'GPU'
  if (servedBy === 'tinker' || servedBy.startsWith('tinker:')) return 'Tinker'
  return servedBy
}

/**
 * Requests per backend, e.g. `GPU 30, Tinker 4 (2 fallback)`.
 * @param servedBy - reply counts by `X-ZB-Served-By` value.
 * @returns the split, or an empty string when no reply said which backend answered.
 */
export function backendSplit(servedBy: Readonly<Record<string, number>>): string {
  const totals = new Map<string, number>()
  let fallback = 0
  for (const [value, count] of Object.entries(servedBy)) {
    const label = backendName(value)
    totals.set(label, (totals.get(label) ?? 0) + count)
    if (value === 'tinker:fallback') fallback += count
  }
  return [...totals].map(([label, count]) => `${label} ${count}${label === 'Tinker' && fallback > 0 ? ` (${fallback} fallback)` : ''}`).join(', ')
}

/**
 * One line for a session's meter, e.g. `1.2M tokens in 34 requests (GPU 30, Tinker 4)`.
 * @param meter - the session's counts.
 * @returns the line.
 */
export function meterLine(meter: Pick<ZeroboundsSessionMeter, 'requests' | 'promptTokens' | 'completionTokens' | 'servedBy'>): string {
  const split = backendSplit(meter.servedBy)
  return `${compactTokens(meter.promptTokens + meter.completionTokens)} tokens in ${grouped(meter.requests)} request${meter.requests === 1 ? '' : 's'}`
    + (split === '' ? '' : ` (${split})`)
}

/**
 * Describe the usage caps shown in the chat meter and `/usage`.
 * @param limits - the chat's configured limits.
 * @returns a label, or null when only concurrency can be limited.
 */
export function limitLabel(limits: ZeroboundsSessionMeter['limits']): string | null {
  const parts: string[] = []
  if (limits.promptTokens !== null) parts.push(`${compactTokens(limits.promptTokens)} prompt tokens`)
  if (limits.requests !== null) parts.push(`${grouped(limits.requests)} request${limits.requests === 1 ? '' : 's'}`)
  return parts.length === 0 ? null : `Limit: ${parts.join(' or ')}`
}
