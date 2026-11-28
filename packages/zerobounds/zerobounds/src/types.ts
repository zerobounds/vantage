/**
 * Browser-safe Zerobounds account vocabulary: the usage snapshot the Host keeps
 * and serves to the Web client through the `zerobounds` Remote namespace.
 * Types only, so a browser plugin can import it without Host values.
 * @module @deepseek-ai/dsh-zerobounds/types
 */

/** One usage window (5-hour, weekly, or the API key's own cap). */
export interface ZeroboundsUsageWindow {
  /** Weighted token limit; null when the window has no limit. */
  readonly limit: number | null
  /** Weighted tokens used in the current window. */
  readonly used: number | null
  /** Weighted tokens left; null when the window has no limit. */
  readonly remaining: number | null
  /** Percent of the limit used, 0–100 (may exceed 100 just past a limit). */
  readonly percentUsed: number | null
  /** ISO time the window ends; null while no window is running. */
  readonly resetsAt: string | null
  /** Key cap period (`day`, `week`, `month`), or the window length label for account windows. */
  readonly period: string
}

/** Warning level derived from the tightest window. */
export type ZeroboundsUsageLevel = 'ok' | 'warn' | 'critical' | 'exhausted'

/** Token counts of the most recent completed model call. */
export interface ZeroboundsTurnUsage {
  readonly promptTokens: number
  readonly completionTokens: number
  readonly totalTokens: number
  /** Public model id that answered. */
  readonly model: string
  /** Whether the server estimated the counts (a stream without a usage chunk). */
  readonly estimated: boolean
  /** ISO time the call finished. */
  readonly at: string
}

/** The Host's current view of the account's usage. */
export interface ZeroboundsUsageSnapshot {
  /** Whether an API key is configured (the key itself never leaves the Host). */
  readonly configured: boolean
  /** API origin, for display. */
  readonly origin: string
  /** Who set the limits (`site default`, `your account`, `admin`), when known. */
  readonly setBy: string | null
  /** True when neither account window has a limit. */
  readonly unlimited: boolean
  readonly session: ZeroboundsUsageWindow | null
  readonly weekly: ZeroboundsUsageWindow | null
  /** The request key's own cap, when it has one. */
  readonly apiKey: ZeroboundsUsageWindow | null
  /** Banked resets the account can spend; null until `/usage` has been read. */
  readonly resetCredits: number | null
  readonly lastTurn: ZeroboundsTurnUsage | null
  readonly level: ZeroboundsUsageLevel
  /** One-line warning for the current level; null at `ok`. */
  readonly warning: string | null
  /** Compact one-line status, the same text the CLI prints. */
  readonly statusLine: string
  /** The full multi-line `/usage` report. */
  readonly report: string
  /** ISO time of the last successful refresh from the API, headers or `GET /usage`. */
  readonly updatedAt: string | null
  /** Last refresh failure, already worded for people; null after a success. */
  readonly error: string | null
}
