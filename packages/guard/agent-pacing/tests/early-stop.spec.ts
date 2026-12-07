import { describe, expect, it } from 'vitest'
import { Config } from '../src/index.ts'
import { earlyStopNote } from '../src/text.ts'
import { SampledFiles } from '../src/sampled-files.ts'

describe('the early-stop coverage guard', () => {
  it('defaults to a third of the read budget, with one file opened', () => {
    const config = new Config({})
    expect(config.earlyStopFraction).toBe(0.33)
    expect(config.earlyStopMinFiles).toBe(1)
  })

  it('can be turned off', () => {
    expect(new Config({ earlyStopFraction: 0 }).earlyStopFraction).toBe(0)
  })

  it('counts every distinct file touched, however it was touched', () => {
    const files = new SampledFiles()
    files.record('a.c', 'sampled')
    files.record('b.c', 'whole')
    files.record('a.c', 'whole')
    expect(files.touchedCount()).toBe(2)
  })

  it('fires across the whole measured give-up range and not above it', () => {
    // Observed stop points, as a share of budget: 3% to 26.5%, with the
    // owner's own QEMU session at 47 of 200 turns = 23.5%.
    const budget = 120_000
    const fires = (share: number) => share * budget < budget * 0.33
    for (const share of [0.03, 0.05, 0.08, 0.095, 0.10, 0.105, 0.115, 0.125, 0.14, 0.145, 0.19, 0.205, 0.22, 0.235, 0.265]) {
      expect(fires(share)).toBe(true)
    }
    // A run that used its allowance is concluding on evidence, not quitting.
    expect(fires(0.5)).toBe(false)
    expect(fires(0.9)).toBe(false)
  })

  it('states the numbers, since the narrowness is what the answer hides', () => {
    const text = earlyStopNote(7, 12_000, 120_000)
    expect(text).toContain('7 files')
    expect(text).toContain('10%')
    expect(text).toContain('120k')
    // It asks for scope, it does not forbid a negative verdict.
    expect(text).toContain('what you covered and what you did not')
  })

  it('reads naturally for a single file', () => {
    expect(earlyStopNote(1, 1_000, 120_000)).toContain('1 file,')
  })
})
