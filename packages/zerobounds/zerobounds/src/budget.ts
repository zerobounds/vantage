/**
 * A chat shares usage counts and a FIFO concurrency queue with its sub-agents
 * and compaction calls. Only explicitly configured usage limits stop new calls.
 * @module @deepseek-ai/dsh-zerobounds/budget
 */

import { LlmError } from '@deepseek-ai/dsh-llm'
import { limitLabel, meterLine } from './format.ts'
import type { ZeroboundsSessionMeter } from './types.ts'

/** Configured limits; 0 turns a limit off. */
export interface BudgetLimits {
  /** Stop new calls at this many reported prompt tokens. */
  readonly maxPromptTokens: number
  /** Maximum calls admitted for the chat. */
  readonly maxRequests: number
  /** Model calls of one session that may run at once. */
  readonly maxConcurrent: number
}

/** One reply's counts. */
export interface BudgetReply {
  readonly promptTokens: number
  readonly completionTokens: number
  /** `X-ZB-Served-By`, when the server sent it. */
  readonly servedBy?: string | undefined
}

class Meter {
  requests = 0
  promptTokens = 0
  completionTokens = 0
  readonly servedBy = new Map<string, number>()
  running = 0
  readonly queue: (() => void)[] = []
  touched = Date.now()

  over(limits: BudgetLimits): boolean {
    return (limits.maxPromptTokens > 0 && this.promptTokens >= limits.maxPromptTokens)
      || (limits.maxRequests > 0 && this.requests >= limits.maxRequests)
  }

  idle(): boolean {
    return this.running === 0 && this.queue.length === 0
  }
}

/** Sessions kept in memory; the least recently used idle ones beyond this are forgotten. */
const MAX_SESSIONS = 500

const aborted = (signal: AbortSignal | undefined): Error =>
  signal?.reason instanceof LlmError ? signal.reason : new LlmError('Zerobounds request aborted', 'ABORTED', { cause: signal?.reason })

/** Chat usage and request admission for one Host. */
export class SessionBudgets {
  private readonly meters = new Map<string, Meter>()
  private readonly listeners = new Set<(rootId: string) => void>()

  /** @param limits - limits shared by each chat and its sub-agents. */
  constructor(private readonly limits: BudgetLimits) {}

  /**
   * Subscribe to meter changes.
   * @param listener - called with the changed session.
   * @returns the unsubscriber.
   */
  onChange(listener: (rootId: string) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  private meterOf(rootId: string): Meter {
    let meter = this.meters.get(rootId)
    if (meter === undefined) {
      meter = new Meter()
      this.meters.set(rootId, meter)
      if (this.meters.size > MAX_SESSIONS) {
        const idle = [...this.meters].filter(([id, m]) => id !== rootId && m.idle()).sort((a, b) => a[1].touched - b[1].touched)
        for (const [id] of idle.slice(0, this.meters.size - MAX_SESSIONS)) this.meters.delete(id)
      }
    }
    meter.touched = Date.now()
    return meter
  }

  private changed(rootId: string): void {
    for (const listener of this.listeners) {
      try { listener(rootId) } catch (_listenerFailed) { /* A display listener cannot veto the update. */ }
    }
  }

  /**
   * Wait for a concurrency slot and count the admitted request. A configured
   * usage cap rejects new calls with `QUOTA` without interrupting running calls.
   * @param rootId - the top-level session.
   * @param signal - the call's cancellation.
   * @returns release, to call once the reply has finished or failed.
   */
  async admit(rootId: string, signal: AbortSignal | undefined): Promise<() => void> {
    const meter = this.meterOf(rootId)
    if (meter.over(this.limits)) throw this.limitError(rootId)
    const cap = this.limits.maxConcurrent
    if (cap > 0 && (meter.running >= cap || meter.queue.length > 0)) {
      // Queued calls start in order; a finishing call hands its slot straight on, so `running` already counts this one.
      await new Promise<void>((resolve, reject) => {
        const go = () => { signal?.removeEventListener('abort', cancel); resolve() }
        const cancel = () => {
          const index = meter.queue.indexOf(go)
          if (index >= 0) meter.queue.splice(index, 1)
          this.changed(rootId)
          reject(aborted(signal))
        }
        if (signal?.aborted === true) { reject(aborted(signal)); return }
        signal?.addEventListener('abort', cancel, { once: true })
        meter.queue.push(go)
        this.changed(rootId)
      })
      // Another request or reply may have used the remaining budget while this call waited.
      if (meter.over(this.limits)) {
        this.release(rootId, meter)
        throw this.limitError(rootId)
      }
    } else {
      meter.running += 1
    }
    meter.requests += 1
    this.changed(rootId)
    let released = false
    return () => {
      if (released) return
      released = true
      this.release(rootId, meter)
    }
  }

  private release(rootId: string, meter: Meter): void {
    const next = meter.queue.shift()
    if (next === undefined) meter.running -= 1
    else next()
    this.changed(rootId)
  }

  private limitError(rootId: string): LlmError {
    const meter = this.meter(rootId)
    return new LlmError(
      `This chat reached its local usage limit (${meter.line}). `
      + 'Raise sessionMaxPromptTokens or sessionMaxRequests in the Zerobounds settings, or start a new chat.',
      'QUOTA',
    )
  }

  /**
   * Count one finished reply.
   * @param rootId - the top-level session.
   * @param reply - token counts and backend.
   */
  record(rootId: string, reply: BudgetReply): void {
    const meter = this.meterOf(rootId)
    meter.promptTokens += reply.promptTokens
    meter.completionTokens += reply.completionTokens
    if (reply.servedBy !== undefined) meter.servedBy.set(reply.servedBy, (meter.servedBy.get(reply.servedBy) ?? 0) + 1)
    this.changed(rootId)
  }

  /**
   * A session's meter.
   * @param rootId - the top-level session.
   * @returns counts, limits and state.
   */
  meter(rootId: string): ZeroboundsSessionMeter {
    const meter = this.meters.get(rootId)
    const configured = (value: number): number | null => (value > 0 ? value : null)
    const base = {
      sessionId: rootId,
      requests: meter?.requests ?? 0,
      promptTokens: meter?.promptTokens ?? 0,
      completionTokens: meter?.completionTokens ?? 0,
      servedBy: Object.fromEntries(meter?.servedBy ?? []),
      running: meter?.running ?? 0,
      queued: meter?.queue.length ?? 0,
      limits: {
        promptTokens: configured(this.limits.maxPromptTokens),
        requests: configured(this.limits.maxRequests),
        concurrent: configured(this.limits.maxConcurrent),
      },
    }
    return { ...base, line: meterLine(base), limitText: limitLabel(base.limits) }
  }
}
