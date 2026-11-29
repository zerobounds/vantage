/**
 * Per-session spending guard. Every model call of a top-level Session, its
 * sub-agents and its compaction calls counts toward one meter: requests,
 * prompt and completion tokens, and which backend answered. A call past the
 * allowance waits while the person is asked whether to keep going, and at
 * most `maxConcurrent` calls of one session run at once; the rest queue.
 * @module @deepseek-ai/dsh-zerobounds/budget
 */

import { LlmError } from '@deepseek-ai/dsh-llm'
import { limitLabel, meterLine } from './format.ts'
import type { ZeroboundsSessionMeter } from './types.ts'

/** Configured limits; 0 turns a limit off. */
export interface BudgetLimits {
  /** Prompt tokens a session may send before it pauses. */
  readonly maxPromptTokens: number
  /** Requests a session may make before it pauses. */
  readonly maxRequests: number
  /** Model calls of one session that may run at once. */
  readonly maxConcurrent: number
}

/** The person's answer when a session reaches its allowance. */
export type BudgetDecision = 'continue' | 'unlimited' | 'stop'

/**
 * Ask the person what to do at the limit; rejects when nobody can answer.
 * @param rootId - the top-level session.
 * @param meter - its counts at the limit.
 * @param signal - aborted once no call waits for the answer any more.
 */
export type BudgetAsk = (rootId: string, meter: ZeroboundsSessionMeter, signal: AbortSignal) => Promise<BudgetDecision>

/** One reply's counts. */
export interface BudgetReply {
  readonly promptTokens: number
  readonly completionTokens: number
  /** `X-ZB-Served-By`, when the server sent it. */
  readonly servedBy?: string | undefined
}

interface Pause {
  readonly decision: Promise<BudgetDecision>
  readonly abort: AbortController
  waiting: number
}

class Meter {
  requests = 0
  promptTokens = 0
  completionTokens = 0
  readonly servedBy = new Map<string, number>()
  /** Current allowance; null means no limit. Grows by one block per "keep going". */
  allowPrompt: number | null
  allowRequests: number | null
  running = 0
  readonly queue: (() => void)[] = []
  pause: Pause | undefined
  touched = Date.now()

  constructor(limits: BudgetLimits) {
    this.allowPrompt = limits.maxPromptTokens > 0 ? limits.maxPromptTokens : null
    this.allowRequests = limits.maxRequests > 0 ? limits.maxRequests : null
  }

  over(): boolean {
    return (this.allowPrompt !== null && this.promptTokens >= this.allowPrompt)
      || (this.allowRequests !== null && this.requests >= this.allowRequests)
  }

  idle(): boolean {
    return this.running === 0 && this.queue.length === 0 && this.pause === undefined
  }
}

/** Sessions kept in memory; the least recently used idle ones beyond this are forgotten. */
const MAX_SESSIONS = 500

const aborted = (signal: AbortSignal | undefined): Error =>
  signal?.reason instanceof LlmError ? signal.reason : new LlmError('Zerobounds request aborted', 'ABORTED', { cause: signal?.reason })

/** All sessions' meters, the concurrency gate, and the pause. */
export class SessionBudgets {
  private readonly meters = new Map<string, Meter>()
  private readonly listeners = new Set<(rootId: string) => void>()

  /**
   * @param limits - configured limits.
   * @param ask - asks the person at a limit; undefined (or a rejection) fails the call instead.
   */
  constructor(private readonly limits: BudgetLimits, private readonly ask: BudgetAsk | undefined) {}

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
      meter = new Meter(this.limits)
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
   * Wait until a call of this session may start: within its allowance (asking
   * the person when it is used up) and under the concurrency cap. An admitted
   * call counts as one request.
   * @param rootId - the top-level session.
   * @param signal - the call's cancellation.
   * @returns release, to call once the reply has finished or failed.
   */
  async admit(rootId: string, signal: AbortSignal | undefined): Promise<() => void> {
    const meter = this.meterOf(rootId)
    while (meter.over()) await this.paused(rootId, meter, signal)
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
    } else {
      meter.running += 1
    }
    meter.requests += 1
    this.changed(rootId)
    let released = false
    return () => {
      if (released) return
      released = true
      const next = meter.queue.shift()
      if (next === undefined) meter.running -= 1
      else next()
      this.changed(rootId)
    }
  }

  private async paused(rootId: string, meter: Meter, signal: AbortSignal | undefined): Promise<void> {
    if (this.ask === undefined) throw this.limitError(rootId)
    let pause = meter.pause
    if (pause === undefined) {
      const abort = new AbortController()
      const created: Pause = {
        abort, waiting: 0,
        decision: this.ask(rootId, this.meter(rootId), abort.signal).then((decision) => {
          // Applied once per answer, however many calls waited on it.
          this.apply(meter, decision)
          return decision
        }).finally(() => {
          if (meter.pause === created) meter.pause = undefined
          this.changed(rootId)
        }),
      }
      // A rejection is handled by every waiter; keep it from surfacing as unhandled.
      created.decision.catch(() => undefined)
      meter.pause = created
      pause = created
      this.changed(rootId)
    }
    const current = pause
    current.waiting += 1
    let decision: BudgetDecision
    try {
      decision = await new Promise<BudgetDecision>((resolve, reject) => {
        const cancel = () => { reject(aborted(signal)) }
        if (signal?.aborted === true) { cancel(); return }
        signal?.addEventListener('abort', cancel, { once: true })
        current.decision.then(resolve, reject).finally(() => { signal?.removeEventListener('abort', cancel) })
      })
    } catch (error) {
      if (signal?.aborted === true) throw error
      throw this.limitError(rootId)
    } finally {
      current.waiting -= 1
      // Nobody waits any more (every call was cancelled): take the question down.
      if (current.waiting === 0 && meter.pause === current) current.abort.abort()
    }
    if (decision === 'stop') throw new LlmError('Stopped at this chat\'s usage limit.', 'ABORTED')
  }

  private apply(meter: Meter, decision: BudgetDecision): void {
    if (decision === 'unlimited') {
      meter.allowPrompt = null
      meter.allowRequests = null
    } else if (decision === 'continue') {
      if (meter.allowPrompt !== null && meter.promptTokens >= meter.allowPrompt) {
        meter.allowPrompt = meter.promptTokens + this.limits.maxPromptTokens
      }
      if (meter.allowRequests !== null && meter.requests >= meter.allowRequests) {
        meter.allowRequests = meter.requests + this.limits.maxRequests
      }
    }
  }

  private limitError(rootId: string): LlmError {
    const meter = this.meter(rootId)
    return new LlmError(
      `This chat reached its usage limit (${limitLabel(meter.limits) ?? 'none'}; used ${meter.line}). `
      + 'Raise sessionMaxPromptTokens or sessionMaxRequests in the zerobounds settings to keep going.',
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
      paused: meter?.pause !== undefined,
      limits: {
        promptTokens: meter === undefined ? configured(this.limits.maxPromptTokens) : meter.allowPrompt,
        requests: meter === undefined ? configured(this.limits.maxRequests) : meter.allowRequests,
        concurrent: configured(this.limits.maxConcurrent),
      },
    }
    return { ...base, line: meterLine(base), limitText: limitLabel(base.limits) }
  }
}
