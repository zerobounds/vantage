/**
 * Server-sent `chat.completion.chunk` events to harness stream chunks. Blocks
 * get indexes in first-seen order (reasoning, text, then each tool call); all
 * blocks close, then `usage`, then `finish`, once the stream reports `[DONE]`.
 * @module @deepseek-ai/dsh-zerobounds/stream
 */

import { randomUUID } from 'node:crypto'
import { brandString } from '@deepseek-ai/dsh-brand'
import { LlmError } from '@deepseek-ai/dsh-llm'
import type { ContentBlock, FinishReason, StreamChunk, ToolCallId } from '@deepseek-ai/dsh-llm'

/**
 * Split an SSE byte stream into `data:` payloads.
 * @param body - response body.
 * @param activity - called for every received piece, for the idle watchdog.
 * @returns each event's data text.
 */
export async function* sseData(body: ReadableStream<Uint8Array>, activity: () => void): AsyncGenerator<string> {
  const decoder = new TextDecoder()
  let buffer = ''
  const reader = body.getReader()
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      activity()
      buffer += decoder.decode(value, { stream: true })
      let cut: number
      while ((cut = buffer.search(/\r?\n\r?\n/u)) >= 0) {
        const frame = buffer.slice(0, cut)
        buffer = buffer.slice(cut).replace(/^\r?\n\r?\n/u, '')
        const data = frame.split(/\r?\n/u).filter(line => line.startsWith('data:')).map(line => line.slice(5).replace(/^ /u, '')).join('\n')
        if (data.length > 0) yield data
      }
    }
    buffer += decoder.decode()
    const tail = buffer.split(/\r?\n/u).filter(line => line.startsWith('data:')).map(line => line.slice(5).replace(/^ /u, '')).join('\n')
    if (tail.length > 0) yield tail
  } finally {
    reader.releaseLock()
  }
}

/** Facts the adapter needs once the stream settles. */
export interface StreamOutcome {
  usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number; estimated?: boolean }
  model?: string
  conversationEnded: boolean
  /** Set once the server sent `[DONE]`: the reply is complete even if the body has not closed yet. */
  done?: boolean
}

interface ToolState { block: number; id: ToolCallId; name: string; args: string }

/**
 * Translate decoded events into stream chunks.
 * @param events - SSE data payloads.
 * @param outcome - filled with usage, model, and the conversation-ended flag.
 * @returns harness chunks obeying the adapter contract.
 */
export async function* translate(events: AsyncIterable<string>, outcome: StreamOutcome): AsyncGenerator<StreamChunk> {
  let next = 0
  let reasoning: { block: number; text: string } | undefined
  let content: { block: number; text: string } | undefined
  const tools = new Map<number, ToolState>()
  let finish: string | undefined
  let done = false
  for await (const data of events) {
    if (data.trim() === '[DONE]') { done = true; outcome.done = true; break }
    let chunk: Record<string, unknown>
    try { chunk = JSON.parse(data) as Record<string, unknown> } catch (_invalidJson) {
      throw new LlmError('Zerobounds stream contained invalid JSON', 'MALFORMED_RESPONSE')
    }
    if (typeof chunk.error === 'object' && chunk.error !== null) {
      const message = (chunk.error as { message?: unknown }).message
      throw new LlmError(
        `The Zerobounds model service failed mid-reply${typeof message === 'string' ? `: ${message}` : ''}`,
        'SERVER',
      )
    }
    if (typeof chunk.model === 'string') outcome.model = chunk.model
    if (typeof chunk.usage === 'object' && chunk.usage !== null) outcome.usage = chunk.usage as NonNullable<StreamOutcome['usage']>
    const meta = chunk.meta as { conversation_ended?: unknown } | undefined
    if (meta?.conversation_ended === true) outcome.conversationEnded = true
    const choice = Array.isArray(chunk.choices) ? chunk.choices[0] as Record<string, unknown> | undefined : undefined
    if (choice === undefined) continue
    const delta = (choice.delta ?? {}) as Record<string, unknown>
    const thought = typeof delta.reasoning_content === 'string' ? delta.reasoning_content : typeof delta.reasoning === 'string' ? delta.reasoning : ''
    if (thought.length > 0) {
      if (reasoning === undefined) {
        reasoning = { block: next++, text: '' }
        yield { type: 'block-start', index: reasoning.block, blockType: 'reasoning' }
      }
      reasoning.text += thought
      yield { type: 'reasoning-delta', index: reasoning.block, text: thought }
    }
    if (typeof delta.content === 'string' && delta.content.length > 0) {
      if (content === undefined) {
        content = { block: next++, text: '' }
        yield { type: 'block-start', index: content.block, blockType: 'text' }
      }
      content.text += delta.content
      yield { type: 'text-delta', index: content.block, text: delta.content }
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const raw of delta.tool_calls as Record<string, unknown>[]) {
        const wireIndex = typeof raw.index === 'number' ? raw.index : 0
        const fn = (raw.function ?? {}) as { name?: unknown; arguments?: unknown }
        let state = tools.get(wireIndex)
        if (state === undefined) {
          const id = typeof raw.id === 'string' && raw.id.length > 0 ? raw.id : `call_${randomUUID().replace(/-/gu, '').slice(0, 24)}`
          state = { block: next++, id: brandString<ToolCallId>(id), name: typeof fn.name === 'string' ? fn.name : '', args: '' }
          tools.set(wireIndex, state)
          yield { type: 'block-start', index: state.block, blockType: 'tool-call' }
        } else if (state.name.length === 0 && typeof fn.name === 'string') {
          state.name = fn.name
        }
        const args = typeof fn.arguments === 'string' ? fn.arguments : ''
        state.args += args
        yield { type: 'tool-call-delta', index: state.block, id: state.id, ...state.name.length > 0 ? { name: state.name } : {}, argumentsDelta: args }
      }
    }
    if (typeof choice.finish_reason === 'string') finish = choice.finish_reason
  }
  if (finish !== undefined) outcome.done = true
  if (!done && finish === undefined) throw new LlmError('The Zerobounds stream closed before the reply finished', 'STREAM_CLOSED')
  const ends: { index: number; block: ContentBlock }[] = []
  if (reasoning !== undefined) ends.push({ index: reasoning.block, block: { type: 'reasoning', text: reasoning.text } })
  if (content !== undefined) ends.push({ index: content.block, block: { type: 'text', text: content.text } })
  for (const tool of tools.values()) {
    if (tool.name.length === 0) throw new LlmError('Zerobounds tool call arrived without a name', 'MALFORMED_RESPONSE')
    ends.push({ index: tool.block, block: { type: 'tool-call', id: tool.id, name: tool.name, arguments: tool.args.length > 0 ? tool.args : '{}' } })
  }
  ends.sort((a, b) => a.index - b.index)
  for (const end of ends) yield { type: 'block-end', index: end.index, block: end.block }
  if (ends.length === 0) throw new LlmError('Zerobounds returned an empty reply', 'EMPTY_RESPONSE')
  const usage = outcome.usage
  if (usage !== undefined && typeof usage.prompt_tokens === 'number' && typeof usage.completion_tokens === 'number') {
    yield {
      type: 'usage',
      usage: {
        inputTokens: usage.prompt_tokens,
        outputTokens: usage.completion_tokens,
        ...typeof usage.total_tokens === 'number' ? { totalTokens: usage.total_tokens } : {},
      },
    }
  }
  const reason: FinishReason = finish === 'length'
    ? { kind: 'max-tokens' }
    : tools.size > 0 || finish === 'tool_calls' ? { kind: 'tool-calls' } : { kind: 'stop' }
  yield { type: 'finish', reason }
}

/**
 * Read what is left of a finished reply's body so the connection closes
 * normally instead of looking like a hang-up to the server. Stops after
 * `graceMs`, then cancels the body; never throws.
 * @param body - the response body, no longer locked by a reader.
 * @param graceMs - how long to wait for the server to close the body.
 * @returns once the body has closed or been cancelled.
 */
export async function drainBody(body: ReadableStream<Uint8Array>, graceMs: number): Promise<void> {
  let reader: ReadableStreamDefaultReader<Uint8Array>
  try { reader = body.getReader() } catch (_lockedOrClosed) { return }
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<'late'>((resolve) => { timer = setTimeout(() => { resolve('late') }, graceMs) })
  try {
    while (true) {
      const next = await Promise.race([reader.read(), late])
      if (next === 'late') { await reader.cancel().catch(() => undefined); return }
      if (next.done) return
    }
  } catch (_bodyFailed) {
    // The reply already finished; a late transport error changes nothing.
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    try { reader.releaseLock() } catch (_released) { /* already released */ }
  }
}
