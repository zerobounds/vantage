import { describe, expect, it } from 'vitest'
import { Config } from '../src/index.ts'

describe('the repeat ceiling', () => {
  it('defaults above every reminder, so a reminded call is never blocked at a threshold', () => {
    const config = new Config({})
    expect(config.denyAfter).toBe(12)
    expect(Math.max(...(config.thresholds ?? []))).toBeLessThan(config.denyAfter ?? 0)
  })

  it('can be turned off, restoring the purely advisory guard', () => {
    expect(new Config({ denyAfter: 0 }).denyAfter).toBe(0)
  })

  it('accepts a custom ceiling', () => {
    expect(new Config({ denyAfter: 30 }).denyAfter).toBe(30)
  })
})
