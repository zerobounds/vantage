import { describe, expect, it } from 'vitest'
import { LlmError } from '@deepseek-ai/dsh-llm'
import { SessionBudgets } from '../src/budget.ts'
import type { BudgetDecision } from '../src/budget.ts'
import { backendSplit, compactTokens, limitLabel, meterLine } from '../src/format.ts'

const tick = () => new Promise(resolve => setTimeout(resolve, 0))

describe('session budgets', () => {
  it('runs at most maxConcurrent calls of one chat at once and starts the rest in order', async () => {
    const budget = new SessionBudgets({ maxPromptTokens: 0, maxRequests: 0, maxConcurrent: 2 }, undefined)
    const first = await budget.admit('chat', undefined)
    const second = await budget.admit('chat', undefined)
    const started: number[] = []
    const third = budget.admit('chat', undefined).then((release) => { started.push(3); return release })
    const fourth = budget.admit('chat', undefined).then((release) => { started.push(4); return release })
    await tick()
    expect(budget.meter('chat')).toMatchObject({ running: 2, queued: 2, requests: 2 })
    // Another chat is not held up.
    ;(await budget.admit('other', undefined))()
    first()
    await tick()
    expect(started).toEqual([3])
    // A new call queues behind the waiting one instead of jumping the queue.
    const fifth = budget.admit('chat', undefined)
    second()
    await tick()
    expect(started).toEqual([3, 4])
    expect(budget.meter('chat')).toMatchObject({ running: 2, queued: 1 })
    ;(await third)()
    ;(await fourth)()
    ;(await fifth)()
    expect(budget.meter('chat')).toMatchObject({ running: 0, queued: 0, requests: 5 })
  })

  it('lets a queued call go when it is cancelled', async () => {
    const budget = new SessionBudgets({ maxPromptTokens: 0, maxRequests: 0, maxConcurrent: 1 }, undefined)
    const release = await budget.admit('chat', undefined)
    const abort = new AbortController()
    const waiting = budget.admit('chat', abort.signal)
    abort.abort()
    await expect(waiting).rejects.toMatchObject({ code: 'ABORTED' })
    expect(budget.meter('chat')).toMatchObject({ queued: 0, requests: 1 })
    release()
    expect(budget.meter('chat').running).toBe(0)
  })

  it('asks once for every call waiting at the limit and applies the answer once', async () => {
    let answer: (decision: BudgetDecision) => void = () => {}
    let asks = 0
    const budget = new SessionBudgets({ maxPromptTokens: 1000, maxRequests: 0, maxConcurrent: 0 }, () => {
      asks += 1
      return new Promise((resolve) => { answer = resolve })
    })
    ;(await budget.admit('chat', undefined))()
    budget.record('chat', { promptTokens: 1200, completionTokens: 30 })
    const waiting = [budget.admit('chat', undefined), budget.admit('chat', undefined)]
    await tick()
    expect(asks).toBe(1)
    expect(budget.meter('chat').paused).toBe(true)
    answer('continue')
    for (const release of await Promise.all(waiting)) release()
    expect(budget.meter('chat')).toMatchObject({ paused: false, requests: 3, limits: { promptTokens: 2200 } })
  })

  it('stops, or lifts the limit, as the person chooses', async () => {
    const decisions: BudgetDecision[] = ['stop', 'unlimited']
    const budget = new SessionBudgets({ maxPromptTokens: 0, maxRequests: 1, maxConcurrent: 0 }, async () => decisions.shift()!)
    ;(await budget.admit('chat', undefined))()
    await expect(budget.admit('chat', undefined)).rejects.toMatchObject({ code: 'ABORTED' })
    ;(await budget.admit('chat', undefined))()
    ;(await budget.admit('chat', undefined))()
    expect(budget.meter('chat')).toMatchObject({ requests: 3, limits: { requests: null } })
  })

  it('fails with the limit when nobody can answer', async () => {
    const budget = new SessionBudgets({ maxPromptTokens: 0, maxRequests: 1, maxConcurrent: 0 }, async () => { throw new Error('headless') })
    ;(await budget.admit('chat', undefined))()
    const error = await budget.admit('chat', undefined).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(LlmError)
    expect(error).toMatchObject({ code: 'QUOTA' })
    expect((error as LlmError).message).toBe('This chat reached its usage limit (1 requests; used 0 tokens in 1 request). '
      + 'Raise sessionMaxPromptTokens or sessionMaxRequests in the zerobounds settings to keep going.')
  })

  it('words the meter plainly', () => {
    expect(compactTokens(950)).toBe('950')
    expect(compactTokens(12_000)).toBe('12K')
    expect(compactTokens(1_234_567)).toBe('1.2M')
    expect(compactTokens(20_000_000)).toBe('20M')
    expect(backendSplit({})).toBe('')
    expect(backendSplit({ 'gpu:dedicated': 3, 'gpu:serverless': 1, 'tinker': 1, 'tinker:fallback': 2 })).toBe('GPU 4, Tinker 3 (2 fallback)')
    expect(meterLine({ requests: 34, promptTokens: 1_190_000, completionTokens: 10_000, servedBy: { 'gpu:dedicated': 34 } })).toBe('1.2M tokens in 34 requests (GPU 34)')
    expect(limitLabel({ promptTokens: 20_000_000, requests: 1500, concurrent: 6 })).toBe('20M tokens or 1,500 requests')
    expect(limitLabel({ promptTokens: null, requests: null, concurrent: null })).toBeNull()
  })
})
