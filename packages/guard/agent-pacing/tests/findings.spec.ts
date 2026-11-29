import { describe, expect, it } from 'vitest'
import { buildReport, carries, extractEvidence, reportText, unreported } from '@deepseek-ai/dsh-agent-pacing/src/findings.ts'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'

const blocks = (text: string): ContentBlock[] => [{ type: 'text', text }]

/**
 * The closing message of the one sub-agent in the audit run that found
 * something, in the shape such a message actually takes.
 */
const REAL_FINDING = 'Found a refcount leak: `drivers/net/virtio_net.c:1842` takes a reference in '
  + 'virtnet_rx_resize() and the error path returns without calling put_page(), so a failed resize '
  + 'leaks one page per queue.'

describe('reportText', () => {
  it('joins text blocks and drops the rest, matching what the parent notice carries', () => {
    expect(reportText([
      { type: 'text', text: 'first' },
      { type: 'image', source: { kind: 'base64', mediaType: 'image/png', data: 'AA' } },
      { type: 'text', text: 'second' },
    ])).toBe('first\nsecond')
  })

  it('is empty for no blocks', () => {
    expect(reportText([])).toBe('')
  })
})

describe('extractEvidence', () => {
  it('picks out paths with line numbers, symbols and backticked spans', () => {
    const evidence = extractEvidence(REAL_FINDING)
    expect(evidence).toContain('drivers/net/virtio_net.c:1842')
    expect(evidence).toContain('virtnet_rx_resize')
    expect(evidence).toContain('put_page')
  })

  it('finds SCREAMING_CASE constants and camelCase identifiers', () => {
    const evidence = extractEvidence('MAX_SKB_FRAGS is compared against skbFragCount in NetDevQueue.')
    expect(evidence).toContain('max_skb_frags')
    expect(evidence).toContain('skbfragcount')
    expect(evidence).toContain('netdevqueue')
  })

  it('finds nothing in prose that names nothing', () => {
    expect(extractEvidence('I looked at the code and it all seems fine to me.')).toEqual([])
    expect(extractEvidence('NOTHING FOUND')).toEqual([])
  })

  it('caps what it keeps and puts the longest token first', () => {
    const text = Array.from({ length: 40 }, (_, index) => `sym_${index}_${'x'.repeat(index)}`).join(' ')
    const evidence = extractEvidence(text)
    expect(evidence).toHaveLength(12)
    expect(evidence[0]!.length).toBeGreaterThanOrEqual(evidence[11]!.length)
  })
})

describe('buildReport', () => {
  it('tracks a report that names something, quoting its opening', () => {
    const report = buildReport('netdev drivers', 'agent-3', blocks(REAL_FINDING))
    expect(report?.label).toBe('netdev drivers')
    expect(report?.agent).toBe('agent-3')
    expect(report?.opening.startsWith('Found a refcount leak')).toBe(true)
    expect(report?.evidence.length).toBeGreaterThan(0)
  })

  // The asymmetry is deliberate: a negative is cheap to drop, a finding is not.
  it('tracks nothing for a child that found nothing, so a lead is never forced over a negative', () => {
    expect(buildReport('mig-iommu', 'agent-4', blocks('NOTHING FOUND'))).toBeUndefined()
    expect(buildReport('mig-iommu', 'agent-4', blocks('I checked and saw no problem at all.'))).toBeUndefined()
  })

  it('tracks nothing for an empty or whitespace-only closing message', () => {
    expect(buildReport('area', 'agent-5', [])).toBeUndefined()
    expect(buildReport('area', 'agent-5', blocks('   \n  '))).toBeUndefined()
  })

  it('ellipsizes a long opening line', () => {
    const report = buildReport('area', 'agent-6', blocks(`leak in foo_bar() ${'and more detail '.repeat(30)}`))
    expect(report?.opening).toHaveLength(160)
    expect(report?.opening.endsWith('…')).toBe(true)
  })

  it('takes the first non-empty line as the opening', () => {
    const report = buildReport('area', 'agent-7', blocks('\n\nleak in foo_bar()\nmore'))
    expect(report?.opening).toBe('leak in foo_bar()')
  })
})

describe('carries', () => {
  const report = buildReport('netdev drivers', 'agent-3', blocks(REAL_FINDING))!

  it('accepts an answer that names the file the report named', () => {
    expect(carries('The bug is in drivers/net/virtio_net.c:1842 on the error path.', report)).toBe(true)
  })

  it('accepts an answer that names the symbol, whatever its case', () => {
    expect(carries('VIRTNET_RX_RESIZE leaks a page.', report)).toBe(true)
  })

  it('accepts an answer that names the sub-agent', () => {
    expect(carries('See agent-3 for the detail.', report)).toBe(true)
  })

  it('rejects an answer that refers to the work without carrying the finding', () => {
    expect(carries('I delegated the sweep and the agents have all reported back.', report)).toBe(false)
  })

  it('rejects an empty answer', () => {
    expect(carries('', report)).toBe(false)
  })

  it('does not match on the child name when the child is unnamed', () => {
    const unnamed = buildReport('area', '', blocks(REAL_FINDING))!
    expect(carries('no relation to this at all', unnamed)).toBe(false)
  })
})

describe('unreported', () => {
  const first = buildReport('netdev', 'agent-1', blocks('leak at drivers/net/core.c:88 in netdev_run()'))!
  const second = buildReport('display', 'agent-2', blocks('races at drivers/gpu/vblank.c:12 in vblank_wait()'))!

  it('returns only the reports the answer dropped', () => {
    expect(unreported('The netdev_run() leak is real.', [first, second])).toEqual([second])
  })

  it('returns every report for an answer that carries none', () => {
    expect(unreported('Done.', [first, second])).toEqual([first, second])
  })

  it('returns nothing when the answer carries both', () => {
    expect(unreported('netdev_run() leaks and vblank_wait() races.', [first, second])).toEqual([])
  })
})
