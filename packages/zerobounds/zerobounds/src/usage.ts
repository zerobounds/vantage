/**
 * In-memory usage state: folded from `GET /usage`, from the `X-Usage-*`
 * headers on every chat reply, and from each reply's `usage` counts. Listeners
 * hear every change and every upward crossing of a warning threshold.
 * @module @deepseek-ai/dsh-zerobounds/usage
 */

import type { WireUsage, WireUsageWindow } from './api.ts'
import { judge, levelRank, statusLine, usageReport } from './format.ts'
import type { ZeroboundsTurnUsage, ZeroboundsUsageLevel, ZeroboundsUsageSnapshot, ZeroboundsUsageWindow } from './types.ts'

const percentOf = (limit: number | null, used: number | null): number | null =>
  limit === null || used === null || limit <= 0 ? null : Math.round((used / limit) * 1000) / 10

function fromWire(window: WireUsageWindow | null, period: string): ZeroboundsUsageWindow | null {
  if (window === null) return null
  return {
    limit: window.limit, used: window.used, remaining: window.remaining,
    percentUsed: window.percent_used ?? percentOf(window.limit, window.used),
    resetsAt: window.resets_at, period: window.period ?? period,
  }
}

function fromHeaders(headers: Headers, name: string, period: string, previous: ZeroboundsUsageWindow | null): ZeroboundsUsageWindow | null {
  const limit = headers.get(`x-usage-${name}-limit`)
  const remaining = headers.get(`x-usage-${name}-remaining`)
  if (limit === null || remaining === null) return previous
  const limitValue = Number(limit)
  const remainingValue = Number(remaining)
  if (!Number.isFinite(limitValue) || !Number.isFinite(remainingValue)) return previous
  const used = Math.max(0, limitValue - remainingValue)
  const resetsAt = headers.get(`x-usage-${name}-resets-at`)
  return {
    limit: limitValue, used, remaining: remainingValue, percentUsed: percentOf(limitValue, used),
    resetsAt: resetsAt === null || resetsAt === '' ? null : resetsAt,
    period: previous?.period ?? period,
  }
}

/** A threshold crossing worth telling the user about. */
export interface UsageWarning {
  readonly level: ZeroboundsUsageLevel
  readonly message: string
}

/** Mutable usage state with change notification. */
export class UsageState {
  private configured = false
  private setBy: string | null = null
  private unlimited = false
  private session: ZeroboundsUsageWindow | null = null
  private weekly: ZeroboundsUsageWindow | null = null
  private apiKey: ZeroboundsUsageWindow | null = null
  private resetCredits: number | null = null
  private lastTurn: ZeroboundsTurnUsage | null = null
  private updatedAt: string | null = null
  private error: string | null = null
  private reportedLevel: ZeroboundsUsageLevel = 'ok'
  private readonly changeListeners = new Set<(snapshot: ZeroboundsUsageSnapshot) => void>()
  private readonly warningListeners = new Set<(warning: UsageWarning) => void>()

  /**
   * @param origin - API origin shown in reports.
   * @param thresholds - warn and critical percentages.
   * @param siteUrl - the website the API belongs to; defaults to https://{origin}.
   */
  constructor(private origin: string, private readonly thresholds: readonly [number, number], private siteUrl: string = `https://${origin}`) {}

  /**
   * Subscribe to snapshot changes.
   * @param listener - called with each new snapshot.
   * @returns the unsubscriber.
   */
  onChange(listener: (snapshot: ZeroboundsUsageSnapshot) => void): () => void {
    this.changeListeners.add(listener)
    return () => { this.changeListeners.delete(listener) }
  }

  /**
   * Subscribe to upward threshold crossings (80%, 95%, exhausted).
   * @param listener - called once per crossing.
   * @returns the unsubscriber.
   */
  onWarning(listener: (warning: UsageWarning) => void): () => void {
    this.warningListeners.add(listener)
    return () => { this.warningListeners.delete(listener) }
  }

  /**
   * Record whether a key is configured and which origin is used.
   * @param configured - a key resolves.
   * @param origin - API origin.
   * @param siteUrl - the website the API belongs to; unchanged when omitted.
   */
  setConnection(configured: boolean, origin: string, siteUrl: string = this.siteUrl): void {
    if (configured === this.configured && origin === this.origin && siteUrl === this.siteUrl) return
    this.configured = configured
    this.origin = origin
    this.siteUrl = siteUrl
    this.changed()
  }

  /**
   * Fold a `GET /usage` response.
   * @param usage - the response body.
   */
  applyReport(usage: WireUsage): void {
    this.configured = true
    this.setBy = usage.account.set_by
    this.unlimited = usage.account.unlimited
    this.session = fromWire(usage.account.session, '5 hours')
    this.weekly = fromWire(usage.account.weekly, '7 days')
    this.apiKey = fromWire(usage.api_key, 'day')
    this.resetCredits = usage.account.reset_credits
    this.updatedAt = new Date().toISOString()
    this.error = null
    this.changed()
  }

  /**
   * Fold the `X-Usage-*` headers of one chat reply.
   * @param headers - response headers.
   */
  applyHeaders(headers: Headers): void {
    const session = fromHeaders(headers, 'session', '5 hours', this.session)
    const weekly = fromHeaders(headers, 'weekly', '7 days', this.weekly)
    const apiKey = fromHeaders(headers, 'key', this.apiKey?.period ?? 'day', this.apiKey)
    if (session === this.session && weekly === this.weekly && apiKey === this.apiKey) return
    this.configured = true
    this.session = session
    this.weekly = weekly
    this.apiKey = apiKey
    this.updatedAt = new Date().toISOString()
    this.changed()
  }

  /**
   * Mark one window used up after a `quota_exceeded` reply.
   * @param window - `session`, `weekly`, or a key period.
   * @param resetsAt - ISO reset time.
   * @param credits - banked resets reported with the error.
   * @param key - whether the key's own cap was hit.
   */
  applyExhausted(window: string | undefined, resetsAt: string | null | undefined, credits: number | undefined, key: boolean): void {
    const exhausted = (previous: ZeroboundsUsageWindow | null, period: string): ZeroboundsUsageWindow => ({
      limit: previous?.limit ?? null, used: previous?.limit ?? previous?.used ?? null, remaining: 0,
      percentUsed: 100, resetsAt: resetsAt ?? previous?.resetsAt ?? null, period: previous?.period ?? period,
    })
    if (key) this.apiKey = exhausted(this.apiKey, window ?? 'day')
    else if (window === 'weekly') this.weekly = exhausted(this.weekly, '7 days')
    else this.session = exhausted(this.session, '5 hours')
    if (typeof credits === 'number') this.resetCredits = credits
    this.configured = true
    this.changed()
  }

  /**
   * Record the token counts of one completed call.
   * @param turn - counts and model.
   */
  applyTurn(turn: ZeroboundsTurnUsage): void {
    this.lastTurn = turn
    this.changed()
  }

  /**
   * Record a refresh failure, already worded for people.
   * @param message - the failure.
   */
  applyError(message: string): void {
    this.error = message
    this.changed()
  }

  /**
   * Update the banked-reset count after spending one.
   * @param credits - remaining credits.
   */
  applyCredits(credits: number): void {
    this.resetCredits = credits
    this.changed()
  }

  /** @returns the current snapshot. */
  snapshot(): ZeroboundsUsageSnapshot {
    const windows = { session: this.session, weekly: this.weekly, apiKey: this.apiKey }
    const { level, warning } = judge(windows, this.thresholds)
    const base = {
      configured: this.configured, origin: this.origin, siteUrl: this.siteUrl, setBy: this.setBy, unlimited: this.unlimited,
      ...windows, resetCredits: this.resetCredits, lastTurn: this.lastTurn, level, warning,
      updatedAt: this.updatedAt, error: this.error,
    }
    const withLine = { ...base, statusLine: statusLine(base), report: '' }
    return { ...withLine, report: usageReport(withLine) }
  }

  private changed(): void {
    const snapshot = this.snapshot()
    if (levelRank(snapshot.level) > levelRank(this.reportedLevel) && snapshot.warning !== null) {
      const warning = { level: snapshot.level, message: snapshot.warning }
      for (const listener of this.warningListeners) {
        try { listener(warning) } catch (_listenerFailed) { /* A display listener cannot veto the update. */ }
      }
    }
    this.reportedLevel = snapshot.level
    for (const listener of this.changeListeners) {
      try { listener(snapshot) } catch (_listenerFailed) { /* A display listener cannot veto the update. */ }
    }
  }
}
