/**
 * HTTP access to the Zerobounds API: Bearer authentication, OpenAI-style error
 * envelopes, and the `Retry-After` / `X-Request-Id` headers. The API key is
 * read per request from a resolver and is never logged or put in an error.
 * @module @deepseek-ai/dsh-zerobounds/api
 */

import { attributionHeaders } from '@deepseek-ai/dsh-llm'
import { isLoopbackHostname } from './site.ts'
import { terminalSafe } from './text.ts'
import type { ZeroboundsAccount } from './types.ts'

/** Default public endpoint. */
export const DEFAULT_BASE_URL = 'https://chat.zerobounds.org/api/v1'

export { isLoopbackHostname, isSitePage } from './site.ts'

/** The `error` object of a Zerobounds error response. */
export interface ZeroboundsErrorBody {
  readonly message?: string
  readonly type?: string
  readonly code?: string | null
  readonly param?: string | null
  readonly window?: string
  readonly reset_credits?: number
  readonly resets_at?: string | null
  readonly meta?: { readonly message_id?: number }
}

/** A failed Zerobounds request with the server's stable fields kept apart from its wording. */
export class ZeroboundsApiError extends Error {
  /**
   * @param status - HTTP status; 0 for a transport failure.
   * @param body - parsed `error` object, empty when the body was not JSON.
   * @param retryAfterMs - `Retry-After` in milliseconds when present.
   * @param requestId - the server's `X-Request-Id`.
   * @param options - error cause.
   */
  constructor(
    readonly status: number,
    readonly body: ZeroboundsErrorBody,
    readonly retryAfterMs: number | undefined,
    readonly requestId: string | undefined,
    options?: ErrorOptions,
  ) {
    super(body.message ?? (status === 0 ? 'Could not reach the Zerobounds API' : `Zerobounds API returned HTTP ${status}`), options)
    this.name = 'ZeroboundsApiError'
  }

  /** The stable error code, e.g. `quota_exceeded`, or an empty string. */
  get code(): string {
    return typeof this.body.code === 'string' ? this.body.code : ''
  }
}

/**
 * Parse `Retry-After` (seconds or HTTP date) into milliseconds.
 * @param headers - response headers.
 * @returns a positive delay, or undefined.
 */
export function retryAfterMs(headers: Headers): number | undefined {
  const value = headers.get('retry-after')
  if (value === null) return undefined
  const delay = /^\d+(?:\.\d+)?$/u.test(value.trim()) ? Number(value) * 1000 : Date.parse(value) - Date.now()
  return Number.isFinite(delay) && delay > 0 ? delay : undefined
}

/**
 * Build a {@link ZeroboundsApiError} from a non-OK response, consuming its body.
 * @param response - the failed response.
 * @returns the error.
 */
export async function apiErrorOf(response: Response): Promise<ZeroboundsApiError> {
  let body: ZeroboundsErrorBody = {}
  let text = ''
  try { text = await response.text() } catch (_unreadableBody) { /* The status still classifies the failure. */ }
  try {
    const parsed: unknown = JSON.parse(text)
    const error = typeof parsed === 'object' && parsed !== null ? (parsed as { error?: unknown }).error : undefined
    if (typeof error === 'object' && error !== null) {
      body = error as ZeroboundsErrorBody
      // The message is printed to terminals and shown in the UI.
      if (typeof body.message === 'string') body = { ...body, message: terminalSafe(body.message) }
    }
  } catch (_nonJsonError) {
    // A proxy or gateway page; the HTTP status classifies it.
  }
  return new ZeroboundsApiError(response.status, body, retryAfterMs(response.headers), response.headers.get('x-request-id') ?? undefined)
}

/** Connection facts for one request. */
export interface ZeroboundsConnection {
  /** API root ending in `/api/v1`, without a trailing slash. */
  readonly baseURL: string
  /** Resolves the key for this request; undefined when none is configured. */
  readonly apiKey: () => Promise<string | undefined>
}

/** Thrown when no key is configured. */
export class ZeroboundsNoKeyError extends Error {
  constructor() {
    super('No Zerobounds API key is configured. Run `zb login`, or set ZEROBOUNDS_API_KEY.')
    this.name = 'ZeroboundsNoKeyError'
  }
}

/**
 * Normalize a base URL: trim and drop trailing slashes. The key travels with
 * every request, so only `https:` is accepted, and plain `http:` only for a
 * loopback host (the local mock).
 * @param url - configured URL.
 * @returns the root used to join endpoint paths.
 * @throws when the URL is not `https:`, or `http:` to a host other than loopback, or carries credentials.
 */
export function normalizeBaseURL(url: string): string {
  const trimmed = url.trim().replace(/\/+$/u, '')
  const parsed = new URL(trimmed)
  if (parsed.username !== '' || parsed.password !== '') throw new Error('The Zerobounds base URL must not contain a user name or password')
  if (parsed.protocol === 'https:') return trimmed
  if (parsed.protocol === 'http:' && isLoopbackHostname(parsed.hostname)) return trimmed
  throw new Error(`The Zerobounds base URL must use https: (plain http: only for 127.0.0.1 or localhost): ${parsed.origin}`)
}

/**
 * The credential reference that records which origin issued the stored key.
 * @param keyRef - the key's reference, e.g. `ZEROBOUNDS_API_KEY`.
 * @returns e.g. `ZEROBOUNDS_API_KEY_ORIGIN`.
 */
export function keyOriginRef(keyRef: string): string {
  return `${keyRef}_ORIGIN`
}

/** A stored key bound to one origin was about to be sent to another; nothing was sent. */
export class ZeroboundsKeyOriginError extends Error {
  /**
   * @param keyOrigin - the origin the key was issued by.
   * @param requested - the origin of the configured base URL.
   */
  constructor(readonly keyOrigin: string, readonly requested: string) {
    super(`The stored Zerobounds API key was not sent to ${new URL(requested).host}: this key belongs to ${new URL(keyOrigin).host}. `
      + `Sign in again for ${new URL(requested).host} (zb login), or unset ZEROBOUNDS_BASE_URL to use ${new URL(keyOrigin).host}.`)
    this.name = 'ZeroboundsKeyOriginError'
  }
}

/**
 * Refuse to send a stored key anywhere but the origin that issued it. A key
 * stored before origins were recorded belongs to the default site.
 * @param boundOrigin - the recorded origin, or undefined when none is recorded.
 * @param baseURL - the normalized API root the request goes to.
 * @throws {ZeroboundsKeyOriginError} when the origins differ.
 */
export function assertKeyOrigin(boundOrigin: string | undefined, baseURL: string): void {
  const requested = new URL(baseURL).origin
  let owner: string
  try { owner = new URL(boundOrigin === undefined || boundOrigin.trim() === '' ? DEFAULT_BASE_URL : boundOrigin.trim()).origin } catch (_invalid) { owner = 'null' }
  if (owner !== requested) throw new ZeroboundsKeyOriginError(owner === 'null' ? new URL(DEFAULT_BASE_URL).origin : owner, requested)
}

/**
 * Send one authenticated request.
 * @param connection - endpoint and key resolver.
 * @param path - endpoint path starting with `/`.
 * @param init - fetch options with an optional serialized JSON body.
 * @returns the OK response; non-OK responses throw {@link ZeroboundsApiError}.
 */
export async function zbFetch(
  connection: ZeroboundsConnection,
  path: string,
  init: { method?: string; body?: string; headers?: Record<string, string>; signal?: AbortSignal; accept?: string } = {},
): Promise<Response> {
  const key = await connection.apiKey()
  if (key === undefined) throw new ZeroboundsNoKeyError()
  let response: Response
  try {
    response = await fetch(`${connection.baseURL}${path}`, {
      method: init.method ?? (init.body === undefined ? 'GET' : 'POST'),
      redirect: 'error',
      ...init.signal === undefined ? {} : { signal: init.signal },
      headers: {
        ...attributionHeaders(),
        'authorization': `Bearer ${key}`,
        'accept': init.accept ?? 'application/json',
        ...init.body === undefined ? {} : { 'content-type': 'application/json' },
        ...init.headers,
      },
      ...init.body === undefined ? {} : { body: init.body },
    })
  } catch (cause) {
    if (init.signal?.aborted === true) throw cause
    throw new ZeroboundsApiError(0, { message: `Could not reach the Zerobounds API at ${new URL(connection.baseURL).origin}` }, undefined, undefined, { cause })
  }
  if (!response.ok) throw await apiErrorOf(response)
  return response
}

/**
 * GET or POST a JSON endpoint.
 * @param connection - endpoint and key resolver.
 * @param path - endpoint path.
 * @param init - request options.
 * @returns the decoded JSON body.
 */
export async function zbJson<T>(
  connection: ZeroboundsConnection,
  path: string,
  init: { method?: string; json?: unknown; headers?: Record<string, string>; signal?: AbortSignal } = {},
): Promise<T> {
  const { json, ...request } = init
  const response = await zbFetch(connection, path, json === undefined ? request : { ...request, body: JSON.stringify(json) })
  return await response.json() as T
}

/** `GET /usage` window fields. */
export interface WireUsageWindow {
  readonly limit: number | null
  readonly used: number | null
  readonly remaining: number | null
  readonly percent_used: number | null
  readonly started_at: string | null
  readonly resets_at: string | null
  readonly window_hours?: number
  readonly window_days?: number
  readonly period?: string
}

/** `GET /usage` response. */
export interface WireUsage {
  readonly object: 'usage'
  readonly account: {
    readonly set_by: string
    readonly unlimited: boolean
    readonly session: WireUsageWindow
    readonly weekly: WireUsageWindow
    readonly reset_credits: number
  }
  readonly api_key: WireUsageWindow | null
}

/** One banked reset. */
export interface WireResetCredit {
  readonly id: number
  readonly granted_at: string
  readonly used_at: string | null
}

/** `GET /usage/resets` response. */
export interface WireResets {
  readonly data: readonly WireResetCredit[]
  readonly used: readonly WireResetCredit[]
}

/** `POST /usage/reset` response. */
export interface WireResetResult {
  readonly reset_id: number
  readonly reset_credits: number
  readonly session: { readonly used: number; readonly remaining: number | null }
  readonly weekly: { readonly used: number; readonly remaining: number | null }
}

/** One model from `GET /models`. */
export interface WireModel {
  readonly id: string
  readonly default?: boolean
  readonly supports_vision?: boolean
  readonly usage_weight?: number
  readonly context_window?: number
  readonly max_output_tokens?: number
  /** Staff only: where the model can run, e.g. `["tinker"]` or `["tinker", "gpu"]`. */
  readonly backends?: readonly string[]
}

/** One session from `GET /sessions`. */
export interface WireSession {
  readonly id: string
  readonly title: string | null
  readonly model: string
  readonly calls: number
  readonly created_at: string
  readonly ended_at: string | null
}

/** `GET /me` response. */
export interface WireMe {
  readonly object: 'user'
  readonly name: string | null
  readonly email: string
  readonly key: { readonly name: string; readonly prefix: string; readonly expires_at: string | null }
  readonly staff?: boolean
}

/**
 * Read the signed-in account behind the connection's key (`GET /me`). Keys
 * created by `zb login` answer 200; pasted or environment keys answer 403
 * `sign_in_required`, which this returns as `null`.
 * @param connection - endpoint and key resolver.
 * @param signal - optional abort signal.
 * @returns the account, or null for a key without a profile. Other failures throw.
 */
export async function fetchAccount(connection: ZeroboundsConnection, signal?: AbortSignal): Promise<ZeroboundsAccount | null> {
  let body: unknown
  try {
    body = await zbJson<unknown>(connection, '/me', signal === undefined ? {} : { signal })
  } catch (error) {
    if (error instanceof ZeroboundsApiError && error.status === 403 && error.code === 'sign_in_required') return null
    throw error
  }
  const text = (value: unknown): string | null => (typeof value === 'string' ? value : null)
  const record = (value: unknown): Record<string, unknown> | null =>
    (typeof value === 'object' && value !== null ? value as Record<string, unknown> : null)
  const me = record(body)
  const key = record(me?.key)
  const email = text(me?.email)
  if (me === null || key === null || email === null) return null
  const name = terminalSafe(text(me.name) ?? '').trim()
  return {
    name: name.length > 0 ? name : null,
    email: terminalSafe(email),
    key: { name: terminalSafe(text(key.name) ?? ''), prefix: terminalSafe(text(key.prefix) ?? ''), expiresAt: text(key.expires_at) },
    staff: me.staff === true,
  }
}

/**
 * The name to greet an account by: its name, else its email.
 * @param account - the signed-in account.
 * @returns display text.
 */
export function accountLabel(account: ZeroboundsAccount): string {
  return account.name ?? account.email
}
