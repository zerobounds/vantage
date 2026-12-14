import { describe, expect, it } from 'vitest'
import { SessionBudgets } from '../src/budget.ts'
import { backendSplit, compactTokens, limitLabel, meterLine } from '../src/format.ts'

const tick = () => new Promise(resolve => setTimeout(resolve, 0))

describe('session budgets', () => {
  it('runs at most maxConcurrent calls of one chat at once and starts the rest in order', async () => {
    const budget = new SessionBudgets({ maxPromptTokens: 0, maxRequests: 0, maxConcurrent: 2 })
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
    const budget = new SessionBudgets({ maxPromptTokens: 0, maxRequests: 0, maxConcurrent: 1 })
    const release = await budget.admit('chat', undefined)
    const abort = new AbortController()
    const waiting = budget.admit('chat', abort.signal)
    abort.abort()
    await expect(waiting).rejects.toMatchObject({ code: 'ABORTED' })
    expect(budget.meter('chat')).toMatchObject({ queued: 0, requests: 1 })
    release()
    expect(budget.meter('chat').running).toBe(0)
  })

  it('rejects queued calls when a running reply reaches the configured prompt token cap', async () => {
    const budget = new SessionBudgets({ maxPromptTokens: 1000, maxRequests: 0, maxConcurrent: 1 })
    const release = await budget.admit('chat', undefined)
    const waiting = [budget.admit('chat', undefined), budget.admit('chat', undefined)]
    budget.record('chat', { promptTokens: 1000, completionTokens: 30 })
    release()
    for (const call of waiting) await expect(call).rejects.toMatchObject({ code: 'QUOTA' })
    expect(budget.meter('chat')).toMatchObject({ running: 0, queued: 0, requests: 1, promptTokens: 1000 })
    await expect(budget.admit('chat', undefined)).rejects.toMatchObject({ code: 'QUOTA' })
  })

  it('admits only the remaining requests when several calls queue for the last slot', async () => {
    const budget = new SessionBudgets({ maxPromptTokens: 0, maxRequests: 2, maxConcurrent: 1 })
    const release = await budget.admit('chat', undefined)
    const second = budget.admit('chat', undefined)
    const third = budget.admit('chat', undefined)
    release()
    ;(await second)()
    await expect(third).rejects.toMatchObject({ code: 'QUOTA' })
    expect(budget.meter('chat')).toMatchObject({ running: 0, queued: 0, requests: 2 })
  })

  it('words the meter plainly', () => {
    expect(compactTokens(950)).toBe('950')
    expect(compactTokens(12_000)).toBe('12K')
    expect(compactTokens(1_234_567)).toBe('1.2M')
    expect(compactTokens(20_000_000)).toBe('20M')
    expect(backendSplit({})).toBe('')
    expect(backendSplit({ 'gpu:dedicated': 3, 'gpu:serverless': 1, 'tinker': 1, 'tinker:fallback': 2 })).toBe('GPU 4, Tinker 3 (2 fallback)')
    expect(meterLine({ requests: 34, promptTokens: 1_190_000, completionTokens: 10_000, servedBy: { 'gpu:dedicated': 34 } })).toBe('1.2M tokens in 34 requests (GPU 34)')
    expect(limitLabel({ promptTokens: null, requests: null, concurrent: null })).toBeNull()
  })
})
