/**
 * Zerobounds: the default and only preconfigured model provider. Registers the
 * `zerobounds` provider route on `ctx.llm`, keeps the account's usage
 * (`ctx.zerobounds`, also the `zerobounds` Remote namespace for the Web
 * client), adds the `/usage`, `/usage-reset`, `/zb-sessions` and `/zb-rate`
 * commands, and can print a status line to stderr after each turn.
 *
 * The API key resolves per request from the credential reference
 * `ZEROBOUNDS_API_KEY`: the managed `$DSH_HOME/.credentials.yaml` (written by
 * `zb login`, mode 0600), then the inherited environment and the Harness-home
 * `.env` (a project `.env` may not set it). A stored key is sent only to the
 * origin recorded beside it (`ZEROBOUNDS_API_KEY_ORIGIN`). The key is never
 * logged, stored elsewhere, or sent to the browser.
 * @module @deepseek-ai/dsh-zerobounds
 */

import { randomUUID } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { CommandDefinitionId } from '@deepseek-ai/dsh-commands/types'
import type {} from '@deepseek-ai/dsh-commands'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { createHash } from 'node:crypto'
import { CREDENTIALS_FILENAME, parseCredentialsDocument, writeStoredRef } from '@deepseek-ai/dsh-credentials-local'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { launchEnvironmentOf } from '@deepseek-ai/dsh-launch-environment'
import { APP_IDENTITY, resolveRetryPolicy } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-user-questions'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type {} from '@deepseek-ai/dsh-session-projection'
import { ZeroboundsAdapter } from './adapter.ts'
import { SessionBudgets } from './budget.ts'
import type { BudgetDecision } from './budget.ts'
import {
  assertKeyOrigin, DEFAULT_BASE_URL, fetchAccount, keyOriginRef, normalizeBaseURL, zbJson, ZeroboundsApiError, ZeroboundsNoKeyError,
} from './api.ts'
import type { WireResetResult, WireResets, WireSession, WireUsage, ZeroboundsConnection } from './api.ts'
import { llmErrorOf } from './errors.ts'
import { DEFAULT_THRESHOLDS, limitLabel, statusLine, turnLine, usageReport, utcLabel } from './format.ts'
import { repliesProjection } from './replies.ts'
import { SessionLinks } from './sessions.ts'
import { browserLogin, deviceLogin, LoginCancelledError, type LoginIo } from './login.ts'
import { revokeKey, signOutMessage, type ZeroboundsRevocation } from './revoke.ts'
import { installToolResultRedaction } from './redact.ts'
import type {
  ZeroboundsAccount, ZeroboundsBackend, ZeroboundsModelBackends, ZeroboundsSessionMeter, ZeroboundsSessionView,
  ZeroboundsSaveKeyResult, ZeroboundsSignInView, ZeroboundsSignOutResult, ZeroboundsTurnUsage,
  ZeroboundsUsageSnapshot, ZeroboundsUseResetResult,
} from './types.ts'
import { UsageState } from './usage.ts'
import { AnnouncementsService } from './announcements.ts'

export type * from './types.ts'
export {
  statusLine, turnLine, usageReport, untilLabel, utcLabel, judge, meterLine, backendName, backendSplit, compactTokens, limitLabel,
} from './format.ts'
export { SessionBudgets } from './budget.ts'
export type { BudgetDecision, BudgetLimits } from './budget.ts'
export {
  DEFAULT_BASE_URL, zbJson, normalizeBaseURL, ZeroboundsApiError, fetchAccount, accountLabel, assertKeyOrigin, keyOriginRef,
  isSitePage, isLoopbackHostname, ZeroboundsKeyOriginError,
} from './api.ts'
export { terminalSafe } from './text.ts'
export { redactJson, redactText, REDACTED } from './redact.ts'
export { llmErrorOf } from './errors.ts'
export { ZeroboundsAdapter, LATEST_MODEL, servedByOf, servedByOfReplay } from './adapter.ts'
export { UsageState } from './usage.ts'
export { browserLogin, deviceLogin, LoginError, LoginCancelledError } from './login.ts'
export type { IssuedKey, LoginIo } from './login.ts'

export { revokeKey, signOutMessage } from './revoke.ts'
export type { ZeroboundsRevocation } from './revoke.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    zerobounds: ZeroboundsService
  }
}

/** Plugin configuration. */
export interface Config {
  /** Provider route id used in model selections. */
  provider: string
  /** API root; empty uses `$ZEROBOUNDS_BASE_URL`, then https://chat.zerobounds.org/api/v1. */
  baseURL: string
  /** Credential reference holding the API key. */
  apiKeyEnv: string
  /** Reasoning effort when a request names none: off, low, high or max. */
  reasoningEffort: string
  /** Send earlier turns' reasoning back as `reasoning_content`. */
  replayReasoning: boolean
  /** Group each harness Session's calls into one Zerobounds session. */
  sessions: boolean
  /** Fail a reply that sends nothing for this long, in ms. */
  streamIdleTimeoutMs: number
  /** Refresh `GET /usage` at most this often, in ms. */
  usageRefreshMs: number
  /** Percent used that triggers a warning. */
  warnPercent: number
  /** Percent used that triggers a critical warning. */
  criticalPercent: number
  /** `stderr` prints per-turn tokens, the status line and warnings to stderr (headless). */
  statusLine: 'off' | 'stderr'
  /** Retries for rate limits, warming GPUs, timeouts and 5xx. */
  maxRetries: number
  /** Longest wait between retries, in ms; a longer `Retry-After` is not retried. */
  maxRetryDelayMs: number
  /** Live site announcements printed to stderr when they arrive: `warnings` (headless), `all`, or `off`. */
  announcementsLine: 'off' | 'warnings' | 'all'
  /** Backend new chats ask for (staff only): `auto`, `gpu` or `tinker`. The CLI's `--backend` sets it. */
  backend: ZeroboundsBackend
  /** Prompt tokens one chat (with its sub-agents) may send before it pauses to ask; 0 for no limit. */
  sessionMaxPromptTokens: number
  /** Requests one chat (with its sub-agents) may make before it pauses to ask; 0 for no limit. */
  sessionMaxRequests: number
  /** Model calls one chat (with its sub-agents) may run at once; the rest wait. 0 for no limit. */
  sessionMaxConcurrent: number
}

export const Config: z<Config> = z.object({
  provider: z.string().default('zerobounds'),
  baseURL: z.string().default(''),
  apiKeyEnv: z.string().role('credential-ref').default('ZEROBOUNDS_API_KEY'),
  reasoningEffort: z.union([z.const('off'), z.const('low'), z.const('high'), z.const('max')]).default('low'),
  replayReasoning: z.boolean().default(false),
  sessions: z.boolean().default(true),
  streamIdleTimeoutMs: z.natural().min(1000).default(600_000),
  usageRefreshMs: z.natural().min(5000).default(60_000),
  warnPercent: z.number().min(1).max(100).default(DEFAULT_THRESHOLDS[0]),
  criticalPercent: z.number().min(1).max(100).default(DEFAULT_THRESHOLDS[1]),
  statusLine: z.union([z.const('off'), z.const('stderr')]).default('off'),
  maxRetries: z.natural().default(8),
  maxRetryDelayMs: z.natural().min(1000).default(120_000),
  announcementsLine: z.union([z.const('off'), z.const('warnings'), z.const('all')]).default('all'),
  backend: z.union([z.const('auto'), z.const('gpu'), z.const('tinker')]).default('auto'),
  sessionMaxPromptTokens: z.natural().default(20_000_000),
  sessionMaxRequests: z.natural().default(1500),
  sessionMaxConcurrent: z.natural().default(6),
}) as z<Config>

export const name = 'zerobounds'

/** Backends a chat can ask for. */
const BACKENDS: readonly ZeroboundsBackend[] = ['auto', 'gpu', 'tinker']

/** How long a `GET /me` answer is reused for the same key. */
const ACCOUNT_MAX_AGE_MS = 5 * 60_000

/** Sign-in phases after which an attempt no longer changes. */
const FINISHED = new Set(['done', 'failed', 'expired', 'cancelled'])

/**
 * Reword a sign-in failure for the Web UI, which has no terminal to run `zb login` in.
 * @param message - the flow's message.
 * @returns the same message, pointing at the in-app button instead.
 */
export function inAppSignInMessage(message: string): string {
  if (/^Cancelled in the browser/u.test(message)) return 'Sign-in was cancelled in the browser.'
  if (/^Timed out/u.test(message)) return 'The sign-in timed out. Try again.'
  if (/^Could not reach/u.test(message)) return "Couldn't reach Zerobounds. Check your connection and try again."
  return message
    .replace(/,? ?(?:then )?run zb login again(?:, or use zb login --key)?\.?/giu, '. Then try again.')
    .replace(/\.\. Then/gu, '. Then')
    .replace(/zb login/gu, 'Sign in with Zerobounds')
}

/** Result of spending a banked reset. */
export interface ZeroboundsResetOutcome {
  readonly resetId: number
  readonly resetCredits: number
}

/**
 * Read a key reference and the origin recorded beside it from
 * `$DSH_HOME/.credentials.yaml` when no credential store is mounted. Like the
 * store, it ignores a file other users can read.
 * @param ref - reference name.
 * @returns the stored key and its recorded origin, if any.
 */
async function storedKey(ref: string): Promise<{ key: string; origin: string | undefined } | undefined> {
  const file = join(resolveDshHome(), CREDENTIALS_FILENAME)
  try {
    if (process.platform !== 'win32' && ((await stat(file)).mode & 0o077) !== 0) return undefined
    const refs = parseCredentialsDocument(await readFile(file, 'utf8'), file).refs
    const key = refs.get(ref)?.trim()
    return key === undefined || key.length === 0 ? undefined : { key, origin: refs.get(keyOriginRef(ref))?.trim() }
  } catch (_absentOrUnreadable) {
    return undefined
  }
}

/** Account usage owner and the `zerobounds` Remote namespace. */
export class ZeroboundsService extends TypertRemoteService {
  static inject = ['llm']

  readonly state: UsageState
  private readonly adapter: ZeroboundsAdapter
  private readonly links: SessionLinks
  private lastFetch = 0
  private inflight: Promise<ZeroboundsUsageSnapshot> | undefined
  private turnTotal: ZeroboundsTurnUsage | undefined
  /** Last `GET /me` answer, keyed by a fingerprint of the key it was read with (never the key). */
  private accountCache: { fingerprint: string; at: number; account: ZeroboundsAccount | null } | undefined
  private accountInflight: Promise<ZeroboundsAccount | null> | undefined
  /** The in-app sign-in, if one was started since the Host came up. */
  private signInRun: { view: ZeroboundsSignInView; abort: AbortController } | undefined
  /** Per-chat request, token and backend meter, allowance and concurrency cap. */
  readonly budgets: SessionBudgets
  /** Backend chosen per top-level Session in this Host run; others use `config.backend`. */
  private readonly backends = new Map<string, ZeroboundsBackend>()

  /**
   * @param ctx - Host context with `llm`.
   * @param config - validated plugin configuration.
   */
  constructor(ctx: Context, private readonly config: Config) {
    super(ctx, 'zerobounds')
    const site = this.site()
    this.state = new UsageState(site.host, [config.warnPercent, config.criticalPercent], site.url)
    this.links = new SessionLinks(join(resolveDshHome(), 'zerobounds', 'sessions.json'), {
      harness: APP_IDENTITY.product, version: APP_IDENTITY.version,
    })
    this.budgets = new SessionBudgets({
      maxPromptTokens: config.sessionMaxPromptTokens,
      maxRequests: config.sessionMaxRequests,
      maxConcurrent: config.sessionMaxConcurrent,
    }, (rootId, meter, signal) => this.askToContinue(rootId, meter, signal))
    this.adapter = new ZeroboundsAdapter({
      connection: () => this.connection(),
      resolveAttachments: () => ctx.get('attachments'),
      providerName: 'Zerobounds',
      defaultEffort: config.reasoningEffort,
      replayReasoning: config.replayReasoning,
      linkSessions: config.sessions,
      streamIdleTimeoutMs: config.streamIdleTimeoutMs,
      modelsMaxAgeMs: 10 * 60_000,
      retryPolicy: resolveRetryPolicy({
        mode: 'normal', maxRetries: config.maxRetries,
        retryableCodes: ['RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT', 'EMPTY_RESPONSE', 'STREAM_CLOSED'],
        backoff: { initialDelayMs: 1000, maxDelayMs: config.maxRetryDelayMs, jitterRatio: 0.1 },
      }, 'zerobounds.retry'),
      usage: this.state,
      links: this.links,
      afterReply: () => { void this.snapshot().catch(() => undefined) },
      budget: this.budgets,
      rootSession: id => this.rootSession(id),
      backend: root => (root === undefined ? undefined : this.backends.get(root)) ?? config.backend,
    })
    const provider = config.provider
    ctx.effect(() => ctx.llm.registerAdapter([provider], this.adapter), 'zerobounds: provider route')
    ctx.effect(() => ctx.llm.registerConfigurableProviders([
      { provider, displayName: 'Zerobounds', settingsNs: name, settingsPath: [], defaultBaseURL: DEFAULT_BASE_URL },
    ]), 'zerobounds: provider directory')
    // The first read tells the status line whether a key is configured; failures only show in /usage.
    ctx.effect(() => {
      const timer = setTimeout(() => { void this.snapshot().catch(() => undefined) }, 0)
      return () => { clearTimeout(timer) }
    }, 'zerobounds: initial usage read')
    // Tool results never carry a stored credential or a Zerobounds key into the session, the UI or the model.
    installToolResultRedaction(ctx, config.apiKeyEnv)
    if (config.statusLine === 'stderr') this.installStderrStatus()
    ctx.inject(['commands'], (commandCtx) => { this.registerCommands(commandCtx) })
    ctx.inject(['sessionProjections'], async (projectionCtx) => { await projectionCtx.sessionProjections.register(repliesProjection) })
  }

  /**
   * The top-level Session a sub-agent Session was started from (following
   * nested sub-agents), so the whole tree shares one meter and backend.
   * @param sessionId - any live Session.
   * @returns the top-level Session id; the id itself when it is top-level or not live.
   */
  rootSession(sessionId: string): string {
    const sessions = this.ctx.get('sessions')
    let id = sessionId
    for (let depth = 0; depth < 64; depth++) {
      const header = sessions?.get(brandString<SessionId>(id))?.header
      if (header?.origin !== 'subagent' || header.parentSession === undefined) return id
      id = String(header.parentSession)
    }
    return id
  }

  /**
   * Ask the person whether a chat that reached its allowance may keep going.
   * Rejects when nobody can answer (headless): the call then fails with the limit.
   * @param rootId - the top-level Session.
   * @param meter - its counts at the limit.
   * @param signal - aborted once no call waits for the answer.
   * @returns the decision.
   */
  private async askToContinue(rootId: string, meter: ZeroboundsSessionMeter, signal: AbortSignal): Promise<BudgetDecision> {
    const questions = this.ctx.get('userQuestions')
    const agent = this.ctx.get('agents')?.get(brandString<SessionId>(rootId))
    if (questions === undefined || agent === undefined) throw new Error('nobody to ask')
    const KEEP = 'Keep going'
    const UNLIMITED = 'No limit for this chat'
    const STOP = 'Stop'
    const answer = await questions.ask({
      questions: [{
        id: 'zerobounds-session-limit',
        header: 'Usage limit',
        question: `This chat has used ${meter.line}. Keep going?`,
        detail: `It pauses at ${limitLabel(meter.limits) ?? 'its limit'}, counting sub-agents.`,
        options: [
          { label: KEEP, description: 'Allow the same amount again' },
          { label: UNLIMITED },
          { label: STOP },
        ],
      }],
      agent,
      signal,
    })
    const item = answer.answers[0]
    const choice = item?.custom ?? item?.selected[0]
    if (choice === KEEP) return 'continue'
    if (choice === UNLIMITED) return 'unlimited'
    agent.cancel({ kind: 'user' })
    return 'stop'
  }

  /**
   * One chat's meter, backend and who answered each reply, for the Web UI.
   * @param sessionId - the Session shown; a sub-agent Session shows its top-level chat's meter.
   * @returns the view.
   */
  @Remote
  session(sessionId: string): Promise<ZeroboundsSessionView> {
    const root = this.rootSession(sessionId)
    return Promise.resolve({
      meter: this.budgets.meter(root),
      backend: this.backends.get(root) ?? this.config.backend,
    })
  }

  /**
   * Choose which backend a chat's requests ask for (staff only; the server refuses others).
   * @param sessionId - the Session; its whole top-level chat changes.
   * @param backend - `auto`, `gpu` or `tinker`.
   * @returns the chat's view afterwards.
   */
  @Remote
  async setBackend(sessionId: string, backend: ZeroboundsBackend): Promise<ZeroboundsSessionView> {
    // Remote input: the type is not a guarantee.
    if (!(BACKENDS as readonly string[]).includes(backend)) throw new Error(`unknown backend: ${backend}`)
    this.backends.set(this.rootSession(sessionId), backend)
    return this.session(sessionId)
  }

  /**
   * Where each model can run (from `GET /models`; staff accounts only see it).
   * @returns backends per model id; empty when unknown.
   */
  @Remote
  async modelBackends(): Promise<ZeroboundsModelBackends> {
    return this.adapter.modelBackends()
  }

  private baseURL(): string {
    let fromEnv: string | undefined
    // The inherited environment or the user's own home `.env`; a project `.env` arrives with a clone.
    try { fromEnv = launchEnvironmentOf(this.ctx).getFrom('ZEROBOUNDS_BASE_URL', ['process', 'user-env'])?.value } catch (_noEnvironment) { fromEnv = undefined }
    return normalizeBaseURL(this.config.baseURL || fromEnv || DEFAULT_BASE_URL)
  }

  /** The website the configured API belongs to (its origin), for display and links. */
  private site(): { host: string; url: string } {
    try {
      const url = new URL(this.baseURL())
      return { host: url.host, url: url.origin }
    } catch (_invalid) {
      return { host: 'chat.zerobounds.org', url: 'https://chat.zerobounds.org' }
    }
  }

  private connection(): ZeroboundsConnection {
    const baseURL = this.baseURL()
    return {
      baseURL,
      apiKey: async () => {
        const key = await this.resolveKey()
        // A stored key goes only to the origin that issued it; an environment key is the person's own choice.
        if (key?.stored === true) assertKeyOrigin(key.origin, baseURL)
        return key?.value
      },
    }
  }

  /**
   * The configured key and where it came from. Compositions without the credential store (headless) still
   * honor the key `zb login` stored, with the store's precedence: the stored key first, then the environment.
   * @returns the key, whether it is the managed stored one, and its recorded origin; undefined when none.
   */
  private async resolveKey(): Promise<{ value: string; stored: boolean; origin: string | undefined } | undefined> {
    const ref = credentialRef(this.config.apiKeyEnv)
    const originRef = credentialRef(keyOriginRef(this.config.apiKeyEnv))
    const credentials = this.ctx.get('credentials')
    if (credentials === undefined) {
      const stored = await storedKey(ref)
      if (stored !== undefined) return { value: stored.key, stored: true, origin: stored.origin }
    } else {
      const resolved = await credentials.resolve(ref)
      const value = resolved?.value.trim()
      // A project `.env` arrives with a clone and may not choose the key (the launcher already refuses it).
      if (resolved !== undefined && value !== undefined && value.length > 0 && resolved.source !== 'project-env') {
        const stored = resolved.source === 'file'
        // Only the managed document records an origin; an environment value of that name is ignored.
        const recorded = stored ? await credentials.resolve(originRef) : undefined
        const origin = recorded?.source === 'file' ? recorded.value : undefined
        return { value, stored, origin }
      }
      return undefined
    }
    let value: string | undefined
    try { value = launchEnvironmentOf(this.ctx).getFrom(ref, ['process', 'user-env'])?.value.trim() } catch (_noEnvironment) { value = undefined }
    return value === undefined || value.length === 0 ? undefined : { value, stored: false, origin: undefined }
  }

  /**
   * Current usage, refreshed from `GET /usage` when older than `usageRefreshMs`.
   * @returns the snapshot; never includes the API key.
   */
  @Remote
  async snapshot(): Promise<ZeroboundsUsageSnapshot> {
    if (Date.now() - this.lastFetch < this.config.usageRefreshMs) {
      // A key stored or removed by another path (the Desktop welcome window, `zb login` or
      // `zb logout` elsewhere) changes who is signed in at once, not after the cache expires.
      let key: string | undefined
      try { key = await this.connection().apiKey() } catch (_unresolvable) { key = undefined }
      if ((key !== undefined) === this.state.snapshot().configured) return this.state.snapshot()
      this.accountCache = undefined
    }
    return this.refresh()
  }

  /**
   * Re-read `GET /usage` now.
   * @returns the refreshed snapshot.
   */
  @Remote
  async refresh(): Promise<ZeroboundsUsageSnapshot> {
    this.inflight ??= (async () => {
      this.lastFetch = Date.now()
      const connection = this.connection()
      const site = this.site()
      try {
        const key = await connection.apiKey()
        this.state.setConnection(key !== undefined, site.host, site.url)
        if (key === undefined) return this.state.snapshot()
        this.state.applyReport(await zbJson<WireUsage>(connection, '/usage'))
      } catch (error) {
        if (error instanceof ZeroboundsNoKeyError) this.state.setConnection(false, site.host, site.url)
        else this.state.applyError(llmErrorOf(error).message)
      }
      return this.state.snapshot()
    })().finally(() => { this.inflight = undefined })
    return this.inflight
  }

  /**
   * The signed-in account behind the configured key (`GET /me`), for the
   * account spot and `zb usage`. Keys created by `zb login` have one; pasted
   * and environment keys answer 403 `sign_in_required`, shown as no account.
   * Cached per key for {@link ACCOUNT_MAX_AGE_MS}; a different key reads
   * again at once. Failures are logged and read as no account.
   * @returns the account, or null when there is no key, no profile, or the read failed.
   */
  @Remote
  async account(): Promise<ZeroboundsAccount | null> {
    const connection = this.connection()
    let key: string | undefined
    try { key = await connection.apiKey() } catch (_unresolvable) { key = undefined }
    if (key === undefined) { this.accountCache = undefined; return null }
    const fingerprint = createHash('sha256').update(`${connection.baseURL}\n${key}`).digest('hex')
    const cached = this.accountCache
    if (cached?.fingerprint === fingerprint && Date.now() - cached.at < ACCOUNT_MAX_AGE_MS) return cached.account
    this.accountInflight ??= (async () => {
      let account: ZeroboundsAccount | null = null
      try {
        account = await fetchAccount({ baseURL: connection.baseURL, apiKey: () => Promise.resolve(key) })
      } catch (error) {
        console.debug(`zerobounds: account read failed: ${llmErrorOf(error).message}`)
      }
      this.accountCache = { fingerprint, at: Date.now(), account }
      return account
    })().finally(() => { this.accountInflight = undefined })
    return this.accountInflight
  }

  /**
   * Sign out on this computer: ask the server to revoke the stored key
   * (`DELETE /auth/key`, best effort with a short timeout; only keys from the
   * browser or device sign-in can be revoked), then remove the stored
   * `ZEROBOUNDS_API_KEY` and its recorded origin from the managed credential
   * store, forget the cached account, and re-read usage. The key is deleted
   * locally whatever the server answers.
   * @returns whether a key was removed, whether one still resolves (environment), how revocation went, and the new usage.
   */
  @Remote
  async signOut(): Promise<ZeroboundsSignOutResult> {
    const ref = credentialRef(this.config.apiKeyEnv)
    const originRef = credentialRef(keyOriginRef(this.config.apiKeyEnv))
    const credentials = this.ctx.get('credentials')
    const revocation = await this.revokeStoredKey()
    let removed: boolean
    if (credentials !== undefined) {
      const before = await credentials.describe(ref)
      // Only the managed document (`file`) is removable; an environment key stays configured.
      removed = before.configured && before.source === 'file'
      await credentials.unset(ref)
      await credentials.unset(originRef)
    } else {
      const file = join(resolveDshHome(), CREDENTIALS_FILENAME)
      removed = await writeStoredRef(file, ref, undefined)
      await writeStoredRef(file, originRef, undefined)
    }
    this.accountCache = undefined
    this.lastFetch = 0
    const usage = await this.refresh()
    return { removed, stillConfigured: usage.configured, usage, revocation, message: signOutMessage(revocation) }
  }

  /**
   * Revoke the stored key at the origin that issued it, before it is deleted.
   * @returns the outcome; `none` without a stored key, `failed` when the key belongs to another origin than the configured one.
   */
  private async revokeStoredKey(): Promise<ZeroboundsRevocation> {
    let key: Awaited<ReturnType<ZeroboundsService['resolveKey']>>
    try { key = await this.resolveKey() } catch (_unreadable) { return 'failed' }
    if (key?.stored !== true) return 'none'
    const baseURL = this.baseURL()
    try { assertKeyOrigin(key.origin, baseURL) } catch (_otherOrigin) { return 'failed' }
    return revokeKey(baseURL, key.value)
  }

  /**
   * Store a key as the managed `ZEROBOUNDS_API_KEY`, where `zb login` keeps it.
   * @param value - the API key; never logged.
   */
  private async storeKey(value: string): Promise<void> {
    const ref = credentialRef(this.config.apiKeyEnv)
    const originRef = credentialRef(keyOriginRef(this.config.apiKeyEnv))
    const origin = new URL(this.baseURL()).origin
    const credentials = this.ctx.get('credentials')
    if (credentials !== undefined) {
      await credentials.set(originRef, origin)
      await credentials.set(ref, value)
    } else {
      const file = join(resolveDshHome(), CREDENTIALS_FILENAME)
      await writeStoredRef(file, originRef, origin)
      await writeStoredRef(file, ref, value)
    }
    this.accountCache = undefined
    this.lastFetch = 0
  }

  /**
   * Start signing in from the Web UI. The Host runs the same flows as `zb
   * login`: for `browser`, a loopback callback on 127.0.0.1 and an approval
   * page the UI opens (falling back to a code when no port can be bound); for
   * `device`, a short code to type on the website. On approval the Host
   * stores the key and re-reads usage. A running attempt of the same method
   * is returned as it is; another method replaces it.
   * @param method - `browser` or `device`.
   * @returns the attempt once it has something to show (an approval page or a code) or has ended.
   */
  @Remote
  async signIn(method: 'browser' | 'device'): Promise<ZeroboundsSignInView> {
    const running = this.signInRun
    if (running !== undefined && !FINISHED.has(running.view.phase)) {
      if (running.view.method === method || (method === 'browser' && running.view.userCode !== null)) return running.view
      running.abort.abort()
    }
    const abort = new AbortController()
    const run = {
      abort,
      view: { id: randomUUID(), method, phase: 'starting', authorizeUrl: null, userCode: null, verificationUri: null, error: null } as ZeroboundsSignInView,
    }
    this.signInRun = run
    const update = (patch: Partial<ZeroboundsSignInView>): void => { run.view = { ...run.view, ...patch } }
    let shown: () => void = () => {}
    const visible = new Promise<void>((resolve) => { shown = resolve })
    const io: LoginIo = {
      say: () => {},
      signal: abort.signal,
      userAgent: `zerobounds-harness/${APP_IDENTITY.version} (+https://chat.zerobounds.org) zb-app`,
      sleep: ms => new Promise<void>((resolve) => { setTimeout(resolve, ms) }),
      // The UI opens the page itself (a browser tab, or the system browser on Desktop).
      openBrowser: (url) => {
        update({ phase: 'waiting', method: 'browser', authorizeUrl: url })
        shown()
        return Promise.resolve(true)
      },
      showDeviceCode: (userCode, verificationUri) => {
        update({ phase: 'waiting', method: 'device', authorizeUrl: null, userCode, verificationUri })
        shown()
      },
    }
    const cleared = { authorizeUrl: null, userCode: null, verificationUri: null }
    void (async () => {
      try {
        const base = this.baseURL()
        const issued = method === 'browser' ? (await browserLogin(base, io)) ?? await deviceLogin(base, io) : await deviceLogin(base, io)
        if (abort.signal.aborted) throw new LoginCancelledError()
        update({ phase: 'saving', ...cleared })
        await this.storeKey(issued.apiKey)
        await this.refresh()
        update({ phase: 'done' })
      } catch (error) {
        if (error instanceof LoginCancelledError || abort.signal.aborted) {
          update({ phase: 'cancelled', ...cleared })
        } else {
          const message = error instanceof Error ? error.message : String(error)
          update({ phase: /^Timed out/u.test(message) ? 'expired' : 'failed', error: inAppSignInMessage(message), ...cleared })
          console.warn(`zerobounds: in-app sign-in did not finish (${run.view.phase})`)
        }
      } finally {
        shown()
      }
    })()
    await visible
    return run.view
  }

  /**
   * The current in-app sign-in, for the UI to follow until it ends.
   * @returns the latest attempt, or null when none was started.
   */
  @Remote
  async signInState(): Promise<ZeroboundsSignInView | null> {
    return this.signInRun?.view ?? null
  }

  /**
   * Stop the running in-app sign-in; its loopback port closes at once.
   * @returns the attempt after cancelling, or null when none was started.
   */
  @Remote
  async cancelSignIn(): Promise<ZeroboundsSignInView | null> {
    const run = this.signInRun
    if (run === undefined) return null
    if (!FINISHED.has(run.view.phase) && run.view.phase !== 'saving') {
      run.abort.abort()
      run.view = { ...run.view, phase: 'cancelled', authorizeUrl: null, userCode: null, verificationUri: null }
    }
    return run.view
  }

  /**
   * Save a pasted API key from the Web UI after checking it against `GET /usage`.
   * The key goes from the browser to this Host only; it is never sent back.
   * @param value - the key as pasted.
   * @returns whether it was saved, and usage afterwards.
   */
  @Remote
  async saveKey(value: string): Promise<ZeroboundsSaveKeyResult> {
    const key = value.trim()
    if (!/^[\x21-\x7e]+$/u.test(key)) return { ok: false, error: 'Paste the whole key, without spaces or quotes.', usage: this.state.snapshot() }
    try {
      await zbJson<WireUsage>({ baseURL: this.baseURL(), apiKey: () => Promise.resolve(key) }, '/usage')
    } catch (error) {
      const status = error instanceof ZeroboundsApiError ? error.status : 0
      const reason = status === 401 ? "That key didn't work. Check it on the API keys page and paste it again."
        : status === 0 ? "Couldn't reach Zerobounds to check the key. Check your connection and try again."
          : llmErrorOf(error).message
      return { ok: false, error: reason, usage: this.state.snapshot() }
    }
    await this.storeKey(key)
    return { ok: true, error: null, usage: await this.refresh() }
  }

  /**
   * Spend the oldest banked reset from the Web UI (the UI confirms first).
   * @returns whether one was spent, and usage afterwards.
   */
  @Remote
  async useReset(): Promise<ZeroboundsUseResetResult> {
    try {
      await this.spendReset(undefined)
      return { ok: true, error: null, usage: this.state.snapshot() }
    } catch (error) {
      const reason = error instanceof ZeroboundsApiError && error.code === 'no_reset_credits' ? "You don't have any banked resets."
        : error instanceof ZeroboundsApiError && error.code === 'reset_not_found' ? 'That reset was already used.'
          : llmErrorOf(error).message
      return { ok: false, error: reason, usage: await this.refresh().catch(() => this.state.snapshot()) }
    }
  }

  /**
   * List banked resets.
   * @returns unused and recently used credits.
   */
  async resets(): Promise<WireResets> {
    return zbJson<WireResets>(this.connection(), '/usage/resets')
  }

  /**
   * Spend one banked reset (`POST /usage/reset`).
   * @param resetId - a specific credit, or undefined for the oldest.
   * @returns the spent id and credits left.
   */
  async spendReset(resetId: number | undefined): Promise<ZeroboundsResetOutcome> {
    const result = await zbJson<WireResetResult>(this.connection(), '/usage/reset', { json: resetId === undefined ? {} : { reset_id: resetId } })
    this.state.applyCredits(result.reset_credits)
    this.lastFetch = 0
    await this.refresh()
    return { resetId: result.reset_id, resetCredits: result.reset_credits }
  }

  private registerCommands(ctx: Context): void {
    const id = (suffix: string) => brandString<CommandDefinitionId>(`@deepseek-ai/dsh-zerobounds/${suffix}`)
    const failure = (error: unknown) => ({ kind: 'error' as const, text: llmErrorOf(error).message })
    ctx.commands.register({
      definitionId: id('usage'), name: 'usage',
      description: 'Show Zerobounds usage: 5-hour and weekly limits, this key\'s cap, banked resets',
      recordInput: false,
      handler: async ({ agent }) => {
        const snapshot = await this.refresh()
        const meter = this.budgets.meter(this.rootSession(String(agent.session.id)))
        const limit = limitLabel(meter.limits)
        const chat = `  This chat      ${meter.line}${limit === null ? '' : `; pauses at ${limit}`}`
        return { kind: 'success', text: `${usageReport(snapshot)}\n${chat}` }
      },
    })
    ctx.commands.register({
      definitionId: id('usage-reset'), name: 'usage-reset',
      description: 'Spend a banked Zerobounds reset to start fresh usage windows (asks for confirmation)',
      input: { hint: '[confirm] [reset-id]' },
      handler: async ({ rawInput }) => {
        const words = rawInput.trim().split(/\s+/u).filter(Boolean)
        const confirmed = words[0] === 'confirm'
        const wanted = words.find(word => /^\d+$/u.test(word))
        try {
          if (!confirmed) {
            const credits = await this.resets()
            if (credits.data.length === 0) return { kind: 'success', text: 'You have no banked resets. An admin can grant them on chat.zerobounds.org.' }
            const list = credits.data.map(credit => `  #${credit.id}  granted ${utcLabel(credit.granted_at) ?? credit.granted_at}`).join('\n')
            return {
              kind: 'success',
              text: `You have ${credits.data.length} banked reset${credits.data.length === 1 ? '' : 's'}:\n${list}\n`
                + 'Spending one ends your 5-hour and weekly windows now, so your next request starts fresh ones. Usage history stays.\n'
                + `To spend ${wanted === undefined ? 'the oldest' : `#${wanted}`}, run: /usage-reset confirm${wanted === undefined ? '' : ` ${wanted}`}`,
            }
          }
          const outcome = await this.spendReset(wanted === undefined ? undefined : Number(wanted))
          return {
            kind: 'success',
            text: `Spent reset #${outcome.resetId}. Your 5-hour and weekly windows start fresh with your next request. Banked resets left: ${outcome.resetCredits}.`,
          }
        } catch (error) {
          if (error instanceof ZeroboundsApiError && error.code === 'no_reset_credits') return { kind: 'error', text: "You don't have any banked resets." }
          if (error instanceof ZeroboundsApiError && error.code === 'reset_not_found') return { kind: 'error', text: "That reset isn't yours, or it's already been used." }
          return failure(error)
        }
      },
    })
    ctx.commands.register({
      definitionId: id('sessions'), name: 'zb-sessions',
      description: 'List your recent Zerobounds API sessions',
      recordInput: false,
      handler: async () => {
        try {
          const list = await zbJson<{ data: WireSession[] }>(this.connection(), '/sessions?limit=10')
          if (list.data.length === 0) return { kind: 'success', text: 'No Zerobounds sessions yet.' }
          const rows = list.data.map(s => `  ${s.id}  ${String(s.calls).padStart(3)} calls  ${s.ended_at === null ? 'open ' : 'ended'}  ${s.model}  ${s.title ?? ''}`)
          return { kind: 'success', text: `Recent Zerobounds sessions:\n${rows.join('\n')}` }
        } catch (error) { return failure(error) }
      },
    })
    ctx.commands.register({
      definitionId: id('rate'), name: 'zb-rate',
      description: 'Rate this conversation for Zerobounds (up or down, with a comment) and close its API session',
      input: { hint: 'up|down [comment]' },
      handler: async ({ agent, rawInput }) => {
        const [rating, ...rest] = rawInput.trim().split(/\s+/u)
        if (rating !== 'up' && rating !== 'down') return { kind: 'error', text: 'Usage: /zb-rate up|down [comment]' }
        const harnessSession = String(agent.session.id)
        const link = await this.links.get(harnessSession)
        if (link === undefined) return { kind: 'error', text: 'This conversation has no Zerobounds session yet.' }
        const comment = rest.join(' ').trim()
        try {
          await zbJson(this.connection(), '/end-session', {
            json: { session_id: link.id, feedback: [{ rating, ...comment.length > 0 ? { comment: comment.slice(0, 10_000) } : {} }] },
          })
        } catch (error) {
          if (!(error instanceof ZeroboundsApiError && error.code === 'session_ended')) return failure(error)
        }
        await this.links.drop(harnessSession)
        return { kind: 'success', text: `Thanks, rated ${rating}. The next message starts a new Zerobounds session.` }
      },
    })
  }

  private installStderrStatus(): void {
    const write = (line: string) => { process.stderr.write(`${line}\n`) }
    this.state.onWarning((warning) => { write(`zb: warning: ${warning.message}`) })
    let seen: ZeroboundsTurnUsage | null = null
    this.state.onChange((snapshot) => {
      const turn = snapshot.lastTurn
      if (turn === null || turn === seen) return
      seen = turn
      const total = this.turnTotal
      this.turnTotal = total === undefined ? turn : {
        ...turn,
        promptTokens: total.promptTokens + turn.promptTokens,
        completionTokens: total.completionTokens + turn.completionTokens,
        totalTokens: total.totalTokens + turn.totalTokens,
        estimated: total.estimated || turn.estimated,
      }
    })
    this.ctx.on('session/event', (session, event) => {
      if (event.type === 'turn/start') this.turnTotal = undefined
      if (event.type !== 'turn/end') return
      if (this.turnTotal !== undefined) write(`zb: ${turnLine(this.turnTotal)}`)
      write(statusLine(this.state.snapshot()))
      const meter = this.budgets.meter(this.rootSession(String(session.id)))
      if (meter.requests > 0) write(`zb: this chat · ${meter.line}`)
    })
  }
}

/**
 * Mount the Zerobounds service and provider route.
 * @param ctx - Host context.
 * @param config - plugin configuration.
 */
export function apply(ctx: Context, config: Config): void {
  ctx.plugin(ZeroboundsService, config)
  // Announcements are read only from the site the stored key belongs to; see AnnouncementsConfig.keyOrigin.
  ctx.plugin(AnnouncementsService, {
    ...config,
    keyOrigin: async () => (await storedKey(credentialRef(config.apiKeyEnv)))?.origin,
  })
}

export { AnnouncementsService, announcementLine, cleanServerText, parseAnnouncements, safeLink } from './announcements.ts'

export const inject = ['llm']
