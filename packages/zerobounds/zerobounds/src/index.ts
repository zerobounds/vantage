/**
 * Zerobounds: the default and only preconfigured model provider. Registers the
 * `zerobounds` provider route on `ctx.llm`, keeps the account's usage
 * (`ctx.zerobounds`, also the `zerobounds` Remote namespace for the Web
 * client), adds the `/usage`, `/usage-reset`, `/zb-sessions` and `/zb-rate`
 * commands, and can print a status line to stderr after each turn.
 *
 * The API key resolves per request from the credential reference
 * `ZEROBOUNDS_API_KEY`: the managed `$DSH_HOME/.credentials.yaml` (written by
 * `zb login`, mode 0600), then the launch environment and `.env` files. The key
 * is never logged, stored elsewhere, or sent to the browser.
 * @module @deepseek-ai/dsh-zerobounds
 */

import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { CommandDefinitionId } from '@deepseek-ai/dsh-commands/types'
import type {} from '@deepseek-ai/dsh-commands'
import { credentialRef, resolveCredentialRef } from '@deepseek-ai/dsh-credentials'
import { createHash } from 'node:crypto'
import { CREDENTIALS_FILENAME, parseCredentialsDocument, writeStoredRef } from '@deepseek-ai/dsh-credentials-local'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { launchEnvironmentOf } from '@deepseek-ai/dsh-launch-environment'
import { APP_IDENTITY, resolveRetryPolicy } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-session'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { ZeroboundsAdapter } from './adapter.ts'
import { DEFAULT_BASE_URL, fetchAccount, normalizeBaseURL, zbJson, ZeroboundsApiError, ZeroboundsNoKeyError } from './api.ts'
import type { WireResetResult, WireResets, WireSession, WireUsage, ZeroboundsConnection } from './api.ts'
import { llmErrorOf } from './errors.ts'
import { DEFAULT_THRESHOLDS, statusLine, turnLine, usageReport, utcLabel } from './format.ts'
import { SessionLinks } from './sessions.ts'
import type { ZeroboundsAccount, ZeroboundsSignOutResult, ZeroboundsTurnUsage, ZeroboundsUsageSnapshot } from './types.ts'
import { UsageState } from './usage.ts'

export type * from './types.ts'
export { statusLine, turnLine, usageReport, untilLabel, utcLabel, judge } from './format.ts'
export { DEFAULT_BASE_URL, zbJson, normalizeBaseURL, ZeroboundsApiError, fetchAccount, accountLabel } from './api.ts'
export { llmErrorOf } from './errors.ts'
export { ZeroboundsAdapter, LATEST_MODEL } from './adapter.ts'
export { UsageState } from './usage.ts'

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
}) as z<Config>

export const name = 'zerobounds'

/** How long a `GET /me` answer is reused for the same key. */
const ACCOUNT_MAX_AGE_MS = 5 * 60_000

/** Result of spending a banked reset. */
export interface ZeroboundsResetOutcome {
  readonly resetId: number
  readonly resetCredits: number
}

/**
 * Read one reference from `$DSH_HOME/.credentials.yaml` when no credential
 * store is mounted. Like the store, it ignores a file other users can read.
 * @param ref - reference name.
 * @returns the stored value, if any.
 */
async function storedKey(ref: string): Promise<string | undefined> {
  const file = join(resolveDshHome(), CREDENTIALS_FILENAME)
  try {
    if (process.platform !== 'win32' && ((await stat(file)).mode & 0o077) !== 0) return undefined
    return parseCredentialsDocument(await readFile(file, 'utf8'), file).refs.get(ref)?.trim()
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

  /**
   * @param ctx - Host context with `llm`.
   * @param config - validated plugin configuration.
   */
  constructor(ctx: Context, private readonly config: Config) {
    super(ctx, 'zerobounds')
    const origin = (() => { try { return new URL(this.baseURL()).host } catch (_invalid) { return 'chat.zerobounds.org' } })()
    this.state = new UsageState(origin, [config.warnPercent, config.criticalPercent])
    this.links = new SessionLinks(join(resolveDshHome(), 'zerobounds', 'sessions.json'), {
      harness: APP_IDENTITY.product, version: APP_IDENTITY.version,
    })
    this.adapter = new ZeroboundsAdapter({
      connection: () => this.connection(),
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
    if (config.statusLine === 'stderr') this.installStderrStatus()
    ctx.inject(['commands'], (commandCtx) => { this.registerCommands(commandCtx) })
  }

  private baseURL(): string {
    let fromEnv: string | undefined
    try { fromEnv = launchEnvironmentOf(this.ctx).get('ZEROBOUNDS_BASE_URL')?.value } catch (_noEnvironment) { fromEnv = undefined }
    return normalizeBaseURL(this.config.baseURL || fromEnv || DEFAULT_BASE_URL)
  }

  private connection(): ZeroboundsConnection {
    return {
      baseURL: this.baseURL(),
      apiKey: async () => {
        const ref = credentialRef(this.config.apiKeyEnv)
        // Compositions without the credential store (headless) still honor the key `zb login` stored,
        // with the store's precedence: the stored key first, then the launch environment.
        const stored = this.ctx.get('credentials') === undefined ? await storedKey(ref) : undefined
        const value = stored ?? (await resolveCredentialRef(this.ctx, ref))?.trim()
        return value === undefined || value.length === 0 ? undefined : value
      },
    }
  }

  /**
   * Current usage, refreshed from `GET /usage` when older than `usageRefreshMs`.
   * @returns the snapshot; never includes the API key.
   */
  @Remote
  async snapshot(): Promise<ZeroboundsUsageSnapshot> {
    if (Date.now() - this.lastFetch < this.config.usageRefreshMs) return this.state.snapshot()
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
      let origin = 'chat.zerobounds.org'
      try { origin = new URL(connection.baseURL).host } catch (_invalid) { /* keep the default label */ }
      try {
        const key = await connection.apiKey()
        this.state.setConnection(key !== undefined, origin)
        if (key === undefined) return this.state.snapshot()
        this.state.applyReport(await zbJson<WireUsage>(connection, '/usage'))
      } catch (error) {
        if (error instanceof ZeroboundsNoKeyError) this.state.setConnection(false, origin)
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
   * Sign out on this computer: remove the stored `ZEROBOUNDS_API_KEY` from the
   * managed credential store (the key itself stays valid until revoked on the
   * API keys page), forget the cached account, and re-read usage.
   * @returns whether a key was removed, whether one still resolves (environment), and the new usage.
   */
  @Remote
  async signOut(): Promise<ZeroboundsSignOutResult> {
    const ref = credentialRef(this.config.apiKeyEnv)
    const credentials = this.ctx.get('credentials')
    let removed: boolean
    if (credentials !== undefined) {
      const before = await credentials.describe(ref)
      // Only the managed document (`file`) is removable; an environment key stays configured.
      removed = before.configured && before.source === 'file'
      await credentials.unset(ref)
    } else {
      removed = await writeStoredRef(join(resolveDshHome(), CREDENTIALS_FILENAME), ref, undefined)
    }
    this.accountCache = undefined
    this.lastFetch = 0
    const usage = await this.refresh()
    return { removed, stillConfigured: usage.configured, usage }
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
      handler: async () => {
        const snapshot = await this.refresh()
        return { kind: 'success', text: usageReport(snapshot) }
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
    this.ctx.on('session/event', (_session, event) => {
      if (event.type === 'turn/start') this.turnTotal = undefined
      if (event.type !== 'turn/end') return
      if (this.turnTotal !== undefined) write(`zb: ${turnLine(this.turnTotal)}`)
      write(statusLine(this.state.snapshot()))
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
}

export const inject = ['llm']
