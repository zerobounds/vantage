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
import { llmErrorOf } from './errors.ts'
import { serialize } from './serialize.ts'
import type { SessionLinks } from './sessions.ts'
import { sseData, translate } from './stream.ts'
import type { StreamOutcome } from './stream.ts'
import type { UsageState } from './usage.ts'

/** The alias that always means the current default model. */
export const LATEST_MODEL = 'latest'

const FALLBACK_CONTEXT = 262_144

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
    const entry = model === LATEST_MODEL ? models?.find(candidate => candidate.default === true) : models?.find(candidate => candidate.id === model)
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
    const body = serialize(options, this.deps.defaultEffort, this.deps.replayReasoning)
    const idle = new AbortController()
    const signal = options.signal === undefined ? idle.signal : AbortSignal.any([idle.signal, options.signal])
    let timer: ReturnType<typeof setTimeout> | undefined
    const pulse = () => {
      if (timer !== undefined) clearTimeout(timer)
      timer = setTimeout(() => { idle.abort(new Error('idle')) }, this.deps.streamIdleTimeoutMs)
    }
    const harnessSession = options.sessionId === undefined ? undefined : String(options.sessionId)
    try {
      pulse()
      let response: Response | undefined
      for (let attempt = 0; response === undefined; attempt++) {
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
          if (attempt === 0 && harnessSession !== undefined && error instanceof ZeroboundsApiError
            && (error.code === 'session_ended' || error.code === 'session_not_found')) {
            await this.deps.links.drop(harnessSession)
            continue
          }
          throw error
        }
      }
      this.deps.usage.applyHeaders(response.headers)
      if (response.body === null) throw new LlmError('Zerobounds returned no response body', 'EMPTY_RESPONSE')
      const outcome: StreamOutcome = { conversationEnded: response.headers.get('x-conversation-ended') === 'true' }
      yield* translate(sseData(response.body, pulse), outcome)
      const usage = outcome.usage
      if (usage !== undefined && typeof usage.prompt_tokens === 'number' && typeof usage.completion_tokens === 'number') {
        this.deps.usage.applyTurn({
          promptTokens: usage.prompt_tokens, completionTokens: usage.completion_tokens,
          totalTokens: usage.total_tokens ?? usage.prompt_tokens + usage.completion_tokens,
          model: outcome.model ?? options.model, estimated: usage.estimated === true, at: new Date().toISOString(),
        })
      }
      if (outcome.conversationEnded && harnessSession !== undefined) await this.deps.links.markEnded(harnessSession)
      this.deps.afterReply()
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
      idle.abort()
    }
  }
}
