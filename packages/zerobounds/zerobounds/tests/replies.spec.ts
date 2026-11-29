import { describe, expect, it } from 'vitest'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { repliesProjection } from '../src/replies.ts'

const reply = (id: string, replayState?: unknown) => ({
  type: 'assistant/message', seq: 1, time: 0, surfaceOp: 'append',
  data: {
    turn: 1, step: 1, stream: [],
    message: { id, role: 'assistant', content: [], source: { kind: 'model', provider: 'zerobounds', model: 'latest', ...replayState === undefined ? {} : { replayState } } },
  },
}) as unknown as SessionEvent

describe('zeroboundsReplies projection', () => {
  it('maps each reply to the backend its server named, and ignores replies without one', () => {
    const empty = repliesProjection.init()
    const plain = repliesProjection.apply(empty, reply('m1'))
    expect(plain).toBe(empty)
    const gpu = repliesProjection.apply(plain, reply('m2', { response: { servedBy: 'gpu:dedicated' } }))
    const fallback = repliesProjection.apply(gpu, reply('m3', { response: { servedBy: 'tinker:fallback' } }))
    expect(fallback).toEqual({ m2: 'gpu:dedicated', m3: 'tinker:fallback' })
    expect(repliesProjection.wire.view(fallback)).toBe(fallback)
    expect(repliesProjection.stateSchema.safeParse(fallback).success).toBe(true)
  })
})
