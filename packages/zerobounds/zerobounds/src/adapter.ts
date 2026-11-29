/**
 * The Zerobounds model adapter: OpenAI-compatible streaming chat completions
 * with Bearer keys, the model catalog from `GET /models`, per-Session server
 * sessions, and usage capture from every reply.
 * @module @deepseek-ai/dsh-zerobounds/adapter
 */

import { brandString } from '@deepseek-ai/dsh-brand'
import { LlmAdapter, LlmError } from '@deepseek-ai/dsh-llm'
import type {
  GenerateOptions, LlmModelInfo, LlmResolvedModelInfo, ReasoningEffortId, ResolvedRetryPolicy, StreamChunk,
} from '@deepseek-ai/dsh-llm'
import { zbFetch, zbJson, ZeroboundsApiError } from './api.ts'
import type { WireModel, ZeroboundsConnection } from './api.ts'
import type { SessionBudgets } from './budget.ts'
import { llmErrorOf } from './errors.ts'
import { serialize } from './serialize.ts'
import type { SessionLinks } from './sessions.ts'
import { drainBody, sseData, translate } from './stream.ts'
import type { StreamOutcome } from './stream.ts'
import type { ZeroboundsBackend, ZeroboundsModelBackends } from './types.ts'
import type { UsageState } from './usage.ts'

/** The alias that always means the current default model. */
export const LATEST_MODEL = 'latest'

const FALLBACK_CONTEXT = 262_144

/** How long a finished reply's body may stay open before it is cancelled. */
const DRAIN_GRACE_MS = 2000

/** `too_many_running` waits handled here, outside the retry budget, and the longest single wait. */
const BUSY_WAITS = 30
const BUSY_MAX_WAIT_MS = 10_000
const BUSY_DEFAULT_WAIT_MS = 2000

/**
 * Wait, or reject when the signal aborts.
 * @param ms - delay.
 * @param signal - cancellation.
 * @returns after the delay.
 */
function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const reason = () => (signal.reason instanceof Error ? signal.reason : new Error('aborted'))
    if (signal.aborted) { reject(reason()); return }
    const timer = setTimeout(() => { signal.removeEventListener('abort', stop); resolve() }, ms)
    const stop = () => { clearTimeout(timer); reject(reason()) }
    signal.addEventListener('abort', stop, { once: true })
  })
}

/**
 * The `X-ZB-Served-By` value of a reply. The server sends it to staff only.
 * @param headers - response headers.
 * @returns e.g. `gpu:dedicated`, `tinker`, `tinker:fallback`; undefined when absent.
 */
export function servedByOf(headers: Headers): string | undefined {
  const value = headers.get('x-zb-served-by')?.trim()
  return value === undefined || value.length === 0 || value.length > 64 ? undefined : value
}

/**
 * Who answered a stored reply, from its replay state.
 * @param replayState - the assistant message source's `replayState`.
 * @returns the `X-ZB-Served-By` value recorded with the reply, if any.
 */
export function servedByOfReplay(replayState: unknown): string | undefined {
  if (typeof replayState !== 'object' || replayState === null) return undefined
  const response = (replayState as { response?: unknown }).response
  if (typeof response !== 'object' || response === null) return undefined
  const servedBy = (response as { servedBy?: unknown }).servedBy
  return typeof servedBy === 'string' ? servedBy : undefined
}
/** Everything the adapter reads per request. */
export interface AdapterDependencies {
  readonly connection: () => ZeroboundsConnection
  readonly providerName: string
  readonly defaultEffort: string
  readonly replayReasoning: boolean
  readonly linkSessions: boolean
  readonly streamIdleTimeoutMs: number
  readonly modelsMaxAgeMs: number
  readonly retryPolicy: ResolvedRetryPolicy
  readonly usage: UsageState
  readonly links: SessionLinks
  /** Called after each reply so the owner can refresh `GET /usage` lazily. */
  readonly afterReply: () => void
  /** Per-session meter, allowance and concurrency cap; absent counts nothing. */
  readonly budget?: SessionBudgets
  /** The top-level Session a (sub-agent) Session belongs to; absent treats every Session as top-level. */
  readonly rootSession?: (sessionId: string) => string
  /** The backend a top-level Session's requests ask for; absent is `auto`. */
  readonly backend?: (rootSessionId: string | undefined) => ZeroboundsBackend
}

interface Catalog {
  readonly models: readonly WireModel[]
  readonly fetchedAt: number
}

/** Zerobounds provider adapter. */
export class ZeroboundsAdapter extends LlmAdapter {
  private catalog: Catalog | undefined
  private catalogLoad: Promise<Catalog | undefined> | undefined

  /** @param deps - connection, policy and state owners. */
  constructor(private readonly deps: AdapterDependencies) {
    super()
  }

  override providerInfo(provider: string) {
    return { id: provider, name: this.deps.providerName }
  }

  override providerRetryPolicy(_provider: string): ResolvedRetryPolicy {
    return this.deps.retryPolicy
  }

  /** Forget the cached catalog, e.g. after the key changes. */
  invalidateCatalog(): void {
    this.catalog = undefined
  }

  private async models(signal?: AbortSignal): Promise<readonly WireModel[] | undefined> {
    const cached = this.catalog
    if (cached !== undefined && Date.now() - cached.fetchedAt < this.deps.modelsMaxAgeMs) return cached.models
    this.catalogLoad ??= (async () => {
      try {
        const list = await zbJson<{ data: WireModel[] }>(this.deps.connection(), '/models', signal === undefined ? {} : { signal })
        this.catalog = { models: list.data.filter(model => typeof model.id === 'string'), fetchedAt: Date.now() }
        return this.catalog
      } catch (_catalogUnavailable) {
        // A missing key or an outage leaves the alias selectable; the request reports the real failure.
        return cached
      } finally {
        this.catalogLoad = undefined
      }
    })()
    return (await this.catalogLoad)?.models
  }

  /**
   * Where each model can run, from `GET /models` (staff accounts only see it).
   * @returns backends per model id, with `latest` naming the default model's; empty when not known.
   */
  async modelBackends(): Promise<ZeroboundsModelBackends> {
    const models = await this.models()
    const out: Record<string, readonly string[]> = {}
    for (const model of models ?? []) {
      if (!Array.isArray(model.backends)) continue
      const backends = model.backends.filter((value): value is string => typeof value === 'string')
      out[model.id] = backends
      if (model.default === true) out[LATEST_MODEL] = backends
    }
    return out
  }

  override async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    const models = await this.models()
    const defaultModel = models?.find(model => model.default === true)
    const latest: LlmModelInfo = {
      provider, id: LATEST_MODEL,
      name: defaultModel === undefined ? 'Latest' : `Latest (${defaultModel.id})`,
      description: 'Always the current default Zerobounds model',
      inputModalities: ['text'],
    }
    const rest = (models ?? []).map((model): LlmModelInfo => ({
      provider, id: model.id, name: model.id,
      ...model.usage_weight === undefined || model.usage_weight === 1 ? {} : { description: `Counts ${model.usage_weight}× toward your limits` },
      inputModalities: ['text'],
    }))
    return [latest, ...rest]
  }

  override async resolveModel(provider: string, model: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    const models = await this.models(signal)
    const entry = model === LATEST_MODEL
      ? models?.find(candidate => candidate.default === true)
      : models?.find(candidate => candidate.id === model)
    const efforts = (['off', 'low', 'high', 'max'] as const).map(id => ({
      id: brandString<ReasoningEffortId>(id),
      name: id === 'off' ? 'No thinking' : id === 'low' ? 'Low' : id === 'high' ? 'High' : 'Max',
    }))
    return {
      provider, id: model,
      name: model === LATEST_MODEL ? `Latest${entry === undefined ? '' : ` (${entry.id})`}` : model,
      inputModalities: ['text'],
      context: { contextWindow: entry?.context_window ?? FALLBACK_CONTEXT },
      reasoning: { efforts, defaultEffort: brandString<ReasoningEffortId>(this.deps.defaultEffort) },
      systemPromptUpdate: 'in-history',
    }
  }

  stream(options: GenerateOptions<string>): AsyncIterable<StreamChunk> {
    return this.generate(options)
  }

  private async * generate(options: GenerateOptions<string>): AsyncGenerator<StreamChunk> {
    const connection = this.deps.connection()
    const harnessSession = options.sessionId === undefined ? undefined : String(options.sessionId)
    const root = harnessSession === undefined ? undefined : this.deps.rootSession?.(harnessSession) ?? harnessSession
    const body = serialize(options, this.deps.defaultEffort, this.deps.replayReasoning, this.deps.backend?.(root) ?? 'auto')
    const idle = new AbortController()
    const signal = options.signal === undefined ? idle.signal : AbortSignal.any([idle.signal, options.signal])
    let timer: ReturnType<typeof setTimeout> | undefined
    const pulse = () => {
      if (timer !== undefined) clearTimeout(timer)
      timer = setTimeout(() => { idle.abort(new Error('idle')) }, this.deps.streamIdleTimeoutMs)
    }
    let release: (() => void) | undefined
    let response: Response | undefined
    const outcome: StreamOutcome = { conversationEnded: false }
    try {
      // Waiting for the session's allowance or a free slot is not an idle stream.
      if (root !== undefined && this.deps.budget !== undefined) release = await this.deps.budget.admit(root, options.signal)
      pulse()
      let relinked = false
      let busy = 0
      while (response === undefined) {
        const serverSession = this.deps.linkSessions && harnessSession !== undefined
          ? await this.deps.links.ensure(connection, harnessSession, signal)
          : undefined
        try {
          response = await zbFetch(connection, '/chat/completions', {
            json: body, signal, accept: 'text/event-stream',
            ...serverSession === undefined ? {} : { headers: { session: serverSession } },
          })
        } catch (error) {
          // A server session ended elsewhere (dashboard or /zb-rate) or deleted: start a fresh one once.
          if (!relinked && harnessSession !== undefined && error instanceof ZeroboundsApiError
            && (error.code === 'session_ended' || error.code === 'session_not_found')) {
            relinked = true
            await this.deps.links.drop(harnessSession)
            continue
          }
          // Too many replies running for this key: a short wait, not a failure, so it stays out of the retry budget.
          if (error instanceof ZeroboundsApiError && error.code === 'too_many_running' && busy < BUSY_WAITS) {
            busy += 1
            if (timer !== undefined) clearTimeout(timer)
            await wait(Math.min(error.retryAfterMs ?? BUSY_DEFAULT_WAIT_MS, BUSY_MAX_WAIT_MS), signal)
            pulse()
            continue
          }
          throw error
        }
      }
      this.deps.usage.applyHeaders(response.headers)
      if (response.body === null) throw new LlmError('Zerobounds returned no response body', 'EMPTY_RESPONSE')
      outcome.conversationEnded = response.headers.get('x-conversation-ended') === 'true'
      const servedBy = servedByOf(response.headers)
      for await (const chunk of translate(sseData(response.body, pulse), outcome)) {
        if (chunk.type !== 'finish') { yield chunk; continue }
        // Account for the reply before handing over the last chunk: a consumer may stop reading at `finish`.
        const usage = outcome.usage
        const prompt = typeof usage?.prompt_tokens === 'number' ? usage.prompt_tokens : undefined
        const completion = typeof usage?.completion_tokens === 'number' ? usage.completion_tokens : undefined
        if (prompt !== undefined && completion !== undefined) {
          this.deps.usage.applyTurn({
            promptTokens: prompt, completionTokens: completion,
            totalTokens: usage?.total_tokens ?? prompt + completion,
            model: outcome.model ?? options.model, estimated: usage?.estimated === true, at: new Date().toISOString(),
          })
        }
        if (root !== undefined) this.deps.budget?.record(root, { promptTokens: prompt ?? 0, completionTokens: completion ?? 0, servedBy })
        if (outcome.conversationEnded && harnessSession !== undefined) await this.deps.links.markEnded(harnessSession)
        this.deps.afterReply()
        yield servedBy === undefined ? chunk : { ...chunk, replayState: { response: { servedBy } } }
      }
    } catch (error) {
      if (idle.signal.aborted && options.signal?.aborted !== true) {
        throw new LlmError(`The Zerobounds stream was idle for ${Math.round(this.deps.streamIdleTimeoutMs / 1000)}s`, 'TIMEOUT', { cause: error })
      }
      if (options.signal?.aborted === true) throw new LlmError('Zerobounds request aborted', 'ABORTED', { cause: error })
      if (error instanceof ZeroboundsApiError) {
        if (error.code === 'quota_exceeded' || error.code === 'key_quota_exceeded') {
          this.deps.usage.applyExhausted(error.body.window, error.body.resets_at, error.body.reset_credits, error.code === 'key_quota_exceeded')
        }
        if (error.code === 'conversation_ended' && harnessSession !== undefined) await this.deps.links.markEnded(harnessSession)
      }
      throw llmErrorOf(error)
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      release?.()
      if (outcome.done === true && response?.body != null) {
        // A finished reply: let the body close on its own (briefly) so the server sees a normal end, not a hang-up.
        void drainBody(response.body, DRAIN_GRACE_MS)
      } else {
        // Failed, cancelled or abandoned mid-reply: drop the connection.
        idle.abort()
      }
    }
  }
}
