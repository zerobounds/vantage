import { describe, expect, it } from 'vitest'
import { PacingMeter, blockBytes } from '@deepseek-ai/dsh-agent-pacing/src/meter.ts'
import type { MeterLimits } from '@deepseek-ai/dsh-agent-pacing/src/meter.ts'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'

const LIMITS: MeterLimits = {
  checkpointEveryCalls: 3,
  readBudgetTokens: 100,
  contextFractionBudget: 0.7,
  bytesPerToken: 4,
  maxConsecutiveDenials: 2,
}

/** Tool output of a chosen byte size. */
const output = (bytes: number): ContentBlock[] => [{ type: 'text', text: 'x'.repeat(bytes) }]

/** Output too small to move the read budget, so only the call count advances. */
const tiny = output(1)

describe('blockBytes', () => {
  it('counts text by its UTF-8 length and anything else by its JSON form', () => {
    expect(blockBytes([{ type: 'text', text: 'abc' }])).toBe(3)
    expect(blockBytes([{ type: 'text', text: 'é' }])).toBe(2)
    expect(blockBytes([])).toBe(0)
    expect(blockBytes([{ type: 'text', text: 'ab' }, { type: 'text', text: 'c' }])).toBe(3)
  })

  it('counts a non-text block rather than ignoring it', () => {
    expect(blockBytes([{ type: 'image', source: { kind: 'base64', mediaType: 'image/png', data: 'AAAA' } }])).toBeGreaterThan(0)
  })
})

describe('the synthesis checkpoint', () => {
  it('fires on every multiple of the configured count', () => {
    const meter = new PacingMeter(LIMITS)
    const kinds = Array.from({ length: 7 }, () => meter.record(tiny).kind)
    expect(kinds).toEqual(['none', 'none', 'checkpoint', 'none', 'none', 'checkpoint', 'none'])
  })

  it('reports the running call count, which is what the note quotes', () => {
    const meter = new PacingMeter(LIMITS)
    meter.record(tiny)
    meter.record(tiny)
    expect(meter.record(tiny)).toEqual({ kind: 'checkpoint', calls: 3 })
  })

  it('is off at 0 and then never fires', () => {
    const meter = new PacingMeter({ ...LIMITS, checkpointEveryCalls: 0 })
    for (let call = 0; call < 20; call += 1) expect(meter.record(tiny).kind).toBe('none')
  })
})

describe('the read budget', () => {
  it('trips once intake passes the allowance and then refuses reads', () => {
    const meter = new PacingMeter(LIMITS)
    expect(meter.shouldRefuse()).toBe(false)
    // 400 bytes at 4 bytes per token is 100 tokens: exactly the allowance.
    expect(meter.record(output(400))).toEqual({ kind: 'read-budget', tokens: 100, budget: 100 })
    expect(meter.shouldRefuse()).toBe(true)
  })

  it('reports the budget verdict only once per crossing, not on every later call', () => {
    const meter = new PacingMeter(LIMITS)
    expect(meter.record(output(400)).kind).toBe('read-budget')
    expect(meter.record(tiny).kind).toBe('none')
  })

  it('gives way after the configured number of refusals rather than deadlocking', () => {
    const meter = new PacingMeter(LIMITS)
    meter.record(output(400))
    expect(meter.shouldRefuse()).toBe(true)
    meter.refused()
    expect(meter.shouldRefuse()).toBe(true)
    meter.refused()
    expect(meter.shouldRefuse()).toBe(false)
  })

  it('grows the allowance by exactly one block on a synthesis, as the spend meter does', () => {
    const meter = new PacingMeter(LIMITS)
    meter.record(output(400))
    meter.synthesised()
    expect(meter.shouldRefuse()).toBe(false)
    // The next 99 tokens stay inside the grown allowance of 200.
    expect(meter.record(output(396)).kind).toBe('none')
    expect(meter.record(output(8)).kind).toBe('read-budget')
  })

  it('clears the refusal count on a synthesis, so a later crossing gets full warning again', () => {
    const meter = new PacingMeter(LIMITS)
    meter.record(output(400))
    meter.refused()
    meter.refused()
    meter.synthesised()
    meter.record(output(400))
    expect(meter.shouldRefuse()).toBe(true)
  })

  it('is off at 0, leaving only the context axis', () => {
    const meter = new PacingMeter({ ...LIMITS, readBudgetTokens: 0, contextFractionBudget: 0 })
    expect(meter.record(output(100_000)).kind).toBe('none')
    expect(meter.shouldRefuse()).toBe(false)
  })
})

describe('the context-window axis', () => {
  it('trips on billed prompt tokens past the configured fraction of the window', () => {
    const meter = new PacingMeter({ ...LIMITS, readBudgetTokens: 0 })
    meter.observeUsage(7_000, 10_000)
    const verdict = meter.record(tiny)
    expect(verdict).toEqual({ kind: 'read-budget', tokens: 7_000, budget: 7_000 })
  })

  it('stays quiet below the fraction', () => {
    const meter = new PacingMeter({ ...LIMITS, readBudgetTokens: 0 })
    meter.observeUsage(6_000, 10_000)
    expect(meter.record(tiny).kind).toBe('none')
  })

  it('is skipped until a window is known, leaving the estimate in charge', () => {
    const meter = new PacingMeter({ ...LIMITS, readBudgetTokens: 0 })
    meter.observeUsage(900_000, 0)
    expect(meter.record(tiny).kind).toBe('none')
  })

  it('keeps the last known window when a later call reports none', () => {
    const meter = new PacingMeter({ ...LIMITS, readBudgetTokens: 0 })
    meter.observeUsage(1_000, 10_000)
    meter.observeUsage(8_000, 0)
    expect(meter.record(tiny).kind).toBe('read-budget')
  })

  it('is off at 0', () => {
    const meter = new PacingMeter({ ...LIMITS, readBudgetTokens: 0, contextFractionBudget: 0 })
    meter.observeUsage(999_999, 10_000)
    expect(meter.record(tiny).kind).toBe('none')
  })
})

describe('precedence between the two notes', () => {
  it('reports the budget rather than the checkpoint when both land on one call, and does not re-fire the skipped checkpoint', () => {
    const meter = new PacingMeter(LIMITS)
    meter.record(tiny)
    meter.record(tiny)
    // Third call: the checkpoint is due AND the budget is crossed. Intake is
    // 102, the two tiny calls having cost a token each.
    expect(meter.record(output(400))).toEqual({ kind: 'read-budget', tokens: 102, budget: 100 })
    // The checkpoint moved past this call rather than firing on the next one.
    expect(meter.record(tiny).kind).toBe('none')
    expect(meter.record(tiny).kind).toBe('none')
    expect(meter.record(tiny).kind).toBe('checkpoint')
  })
})
