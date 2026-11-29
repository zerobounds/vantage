/**
 * The `zeroboundsReplies` Session projection: which backend answered each
 * reply, folded from the `X-ZB-Served-By` value the adapter stores in each
 * assistant message's replay state. Durable through the Session log, so the
 * labels survive a restart; empty for accounts the server does not tell.
 * @module @deepseek-ai/dsh-zerobounds/replies
 */

import { z } from 'zod'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import { servedByOfReplay } from './adapter.ts'
import type { ZeroboundsReplyBackends } from './types.ts'

const schema = z.record(z.string(), z.string().max(64))

/** The projection unit registered on `ctx.sessionProjections`. */
export const repliesProjection = {
  key: 'zeroboundsReplies',
  stateVersion: 1,
  stateSchema: schema,
  init: () => ({}),
  apply: (state, event) => {
    if (event.type !== 'assistant/message') return state
    const servedBy = servedByOfReplay(event.data.message.source.replayState)
    if (servedBy === undefined) return state
    return { ...state, [String(event.data.message.id)]: servedBy }
  },
  wire: { viewSchema: schema, view: state => state, summary: false },
} satisfies ProjectionDefinition<'zeroboundsReplies', ZeroboundsReplyBackends>
