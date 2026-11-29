import { describe, expect, it } from 'vitest'
import { findDuplicate, overlap, scopeWords } from '@deepseek-ai/dsh-agent-pacing/src/scopes.ts'
import type { Claim } from '@deepseek-ai/dsh-agent-pacing/src/scopes.ts'

const claim = (scope: string, agent: string): Claim => ({ scope, words: scopeWords(scope), agent, running: true })

describe('scopeWords', () => {
  it('drops case, punctuation and one-character words', () => {
    expect([...scopeWords('Netdev/PCI: a driver!')]).toEqual(['netdev', 'pci', 'driver'])
  })

  it('drops the verbs a lead wraps around the area that matters', () => {
    expect([...scopeWords('audit the netdev drivers')]).toEqual(['netdev', 'drivers'])
    expect([...scopeWords('review display subsystem code')]).toEqual(['display'])
  })

  it('keeps the words of a label made only of filler, so two such labels do not match on emptiness', () => {
    expect([...scopeWords('audit the code')]).toEqual(['audit', 'the', 'code'])
    expect(overlap(scopeWords('audit the code'), scopeWords('review the module'))).toBeLessThan(1)
  })
})

describe('overlap', () => {
  it('scores a label wholly contained in a longer one as a full match', () => {
    expect(overlap(scopeWords('netdev'), scopeWords('netdev driver initialisation'))).toBe(1)
  })

  it('scores unrelated areas at zero', () => {
    expect(overlap(scopeWords('netdev drivers'), scopeWords('display pipeline'))).toBe(0)
  })

  // `path` is filler, so both labels reduce to two words sharing one.
  it('scores a partial word overlap between the two extremes', () => {
    expect(overlap(scopeWords('netdev rx path'), scopeWords('netdev tx path'))).toBe(0.5)
  })

  it('is zero when either side has no words', () => {
    expect(overlap(new Set(), scopeWords('netdev'))).toBe(0)
    expect(overlap(scopeWords('netdev'), new Set())).toBe(0)
  })
})

describe('findDuplicate', () => {
  // The audit's own case: netdev twice and display twice, ~570 tool calls
  // spent re-covering two areas.
  it('matches the two labels a lead actually wrote for one area', () => {
    const claims = [claim('netdev subsystem', 'agent-1'), claim('display pipeline', 'agent-2')]
    expect(findDuplicate(claims, scopeWords('audit netdev drivers'), 0.5)?.agent).toBe('agent-1')
    expect(findDuplicate(claims, scopeWords('review the display path'), 0.5)?.agent).toBe('agent-2')
  })

  it('passes a genuinely different area', () => {
    const claims = [claim('netdev subsystem', 'agent-1')]
    expect(findDuplicate(claims, scopeWords('iommu page tables'), 0.5)).toBeUndefined()
  })

  it('returns the first owner when several areas would match', () => {
    const claims = [claim('netdev rx', 'agent-1'), claim('netdev tx', 'agent-2')]
    expect(findDuplicate(claims, scopeWords('netdev'), 0.5)?.agent).toBe('agent-1')
  })

  it('respects the threshold', () => {
    const claims = [claim('netdev rx path', 'agent-1')]
    const words = scopeWords('netdev tx path')
    expect(findDuplicate(claims, words, 0.5)).toBeDefined()
    expect(findDuplicate(claims, words, 0.9)).toBeUndefined()
  })

  it('finds nothing in an empty table', () => {
    expect(findDuplicate([], scopeWords('netdev'), 0.5)).toBeUndefined()
  })
})
