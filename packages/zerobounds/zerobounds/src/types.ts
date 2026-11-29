/**
 * Browser-safe Zerobounds account vocabulary: the usage snapshot the Host keeps
 * and serves to the Web client through the `zerobounds` Remote namespace.
 * Types only, so a browser plugin can import it without Host values.
 * @module @deepseek-ai/dsh-zerobounds/types
 */

import type { SessionProjectionSummaryExcluded } from '@deepseek-ai/dsh-session-projection/types'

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
  /** The Zerobounds site the API belongs to, e.g. https://chat.zerobounds.org, for links such as `{site}/keys`. */
  readonly siteUrl: string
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

/** The API key a signed-in account is using, as `GET /me` describes it (never the key itself). */
export interface ZeroboundsAccountKey {
  /** Key name, e.g. `Harness on laptop`. */
  readonly name: string
  /** First characters of the key, for recognizing it on the API keys page. */
  readonly prefix: string
  /** ISO expiry; null when the key does not expire. */
  readonly expiresAt: string | null
}

/**
 * The signed-in account from `GET /me`. Only keys created by the browser or
 * device sign-in (`zb login`) have one; pasted and environment keys do not.
 */
export interface ZeroboundsAccount {
  /** Display name; null when the account has none (show the email instead). */
  readonly name: string | null
  readonly email: string
  readonly key: ZeroboundsAccountKey
  /** Whether the account is Zerobounds staff (may pick the backend); false when the server does not say. */
  readonly staff: boolean
}

/** Outcome of signing out from the Web UI. */
export interface ZeroboundsSignOutResult {
  /** Whether a stored key was removed from the credential store. */
  readonly removed: boolean
  /** Whether a key still resolves afterwards (e.g. ZEROBOUNDS_API_KEY in the environment). */
  readonly stillConfigured: boolean
  /** Usage after signing out. */
  readonly usage: ZeroboundsUsageSnapshot
  /**
   * How asking the server to revoke the key went: `revoked`, `pasted` (a pasted key, which only the API keys
   * page revokes), `failed` (unreachable, or another answer), or `none` (no stored key).
   */
  readonly revocation: 'revoked' | 'pasted' | 'failed' | 'none'
  /** What to tell the person about the key beyond "signed out"; null when there is nothing to add. */
  readonly message: string | null
}

/** Where an in-app sign-in is. */
export type ZeroboundsSignInPhase = 'starting' | 'waiting' | 'saving' | 'done' | 'failed' | 'expired' | 'cancelled'

/**
 * One in-app sign-in, as the Web UI sees it. The Host runs the flow (and, for
 * the browser method, the loopback callback) and stores the key; this view
 * carries only what the person needs to finish it, never the key.
 */
export interface ZeroboundsSignInView {
  /** Attempt id; a new sign-in replaces the old one. */
  readonly id: string
  /** `browser` (approve on the website, callback to this computer) or `device` (type a code). */
  readonly method: 'browser' | 'device'
  readonly phase: ZeroboundsSignInPhase
  /** Browser method: the approval page to open. */
  readonly authorizeUrl: string | null
  /** Device method: the short code to enter at {@link verificationUri}. */
  readonly userCode: string | null
  readonly verificationUri: string | null
  /** Why the sign-in stopped, worded for people; null unless failed or expired. */
  readonly error: string | null
}

/** Outcome of saving a pasted API key from the Web UI. */
export interface ZeroboundsSaveKeyResult {
  readonly ok: boolean
  /** Why the key was not saved, worded for people. */
  readonly error: string | null
  readonly usage: ZeroboundsUsageSnapshot
}

/** Outcome of spending a banked reset from the Web UI. */
export interface ZeroboundsUseResetResult {
  readonly ok: boolean
  /** Why no reset was spent, worded for people. */
  readonly error: string | null
  readonly usage: ZeroboundsUsageSnapshot
}

/** A site announcement from `GET /announcements`, cleaned for display. */
export interface ZeroboundsAnnouncement {
  /** Server id; a changed message gets a new id. */
  readonly id: number
  readonly tone: 'warning' | 'info'
  /** Plain text without control characters, at most 240 characters. */
  readonly message: string
  /** An `https:` link and its label (the link's host when the server gave none); null without one. */
  readonly link: { readonly url: string; readonly label: string } | null
}

/** Which backend a request asks for; `auto` sends nothing and lets the server choose. */
export type ZeroboundsBackend = 'auto' | 'gpu' | 'tinker'

/** One top-level Session's model use, including its sub-agents and compaction calls. */
export interface ZeroboundsSessionMeter {
  /** The top-level Session the counts belong to. */
  readonly sessionId: string
  readonly requests: number
  readonly promptTokens: number
  readonly completionTokens: number
  /**
   * Replies by `X-ZB-Served-By` value (`gpu:dedicated`, `tinker`, `tinker:fallback`, ...).
   * Empty when the server does not say (it tells staff accounts only).
   */
  readonly servedBy: Readonly<Record<string, number>>
  /** Calls running now. */
  readonly running: number
  /** Calls waiting for a free slot. */
  readonly queued: number
  /** Whether calls are held until the person answers the limit question. */
  readonly paused: boolean
  /** The current allowance; null means no limit. */
  readonly limits: { readonly promptTokens: number | null; readonly requests: number | null; readonly concurrent: number | null }
  /** The counts in one line, e.g. `1.2M tokens in 34 requests`. */
  readonly line: string
  /** Where the chat pauses, e.g. `20M tokens or 1,500 requests`; null without a limit. */
  readonly limitText: string | null
}

/** What the Web UI shows for one Session: the meter and the chosen backend. */
export interface ZeroboundsSessionView {
  readonly meter: ZeroboundsSessionMeter
  /** The backend this Session's requests ask for. */
  readonly backend: ZeroboundsBackend
}

/** `X-ZB-Served-By` per assistant message id, for replies whose server said (staff accounts only). */
export type ZeroboundsReplyBackends = Readonly<Record<string, string>>

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionMap {
    /** Who answered each reply; see {@link ZeroboundsReplyBackends}. Not in Session summaries. */
    zeroboundsReplies: SessionProjectionSummaryExcluded<ZeroboundsReplyBackends>
  }
}

/** Backends per model id (staff only); `latest` names the default model's. */
export type ZeroboundsModelBackends = Readonly<Record<string, readonly string[]>>
