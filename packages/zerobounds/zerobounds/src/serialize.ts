/**
 * Harness request history to the OpenAI chat-completions body the Zerobounds
 * API accepts. Zerobounds models are text-only, so images become a short text
 * placeholder rather than failing the whole request.
 * @module @deepseek-ai/dsh-zerobounds/serialize
 */

import { LlmError } from '@deepseek-ai/dsh-llm'
import type { ContentBlock, GenerateOptions, RequestMessage } from '@deepseek-ai/dsh-llm'

/** One OpenAI chat message as sent. */
export type WireMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string }
  | { role: 'assistant'; content: string | null; reasoning_content?: string; tool_calls?: WireToolCall[] }
  | { role: 'tool'; tool_call_id: string; content: string }

/** One assistant tool call as sent. */
export interface WireToolCall {
  id: string
  type: 'function'
  function: { name: string; arguments: string }
}

/** The request body. */
export interface WireRequest {
  model: string
  messages: WireMessage[]
  stream: true
  stream_options: { include_usage: true }
  reasoning_effort?: false | 'low' | 'high' | 'max'
  max_tokens?: number
  temperature?: number
  stop?: string[]
  /** Staff only: which backend answers; omitted for automatic. */
  backend?: 'gpu' | 'tinker'
  tools?: { type: 'function'; function: { name: string; description: string; parameters: Record<string, unknown> } }[]
}

/** Selectable reasoning efforts in ascending order; `off` maps to `reasoning_effort: false`. */
export const REASONING_EFFORTS = ['off', 'low', 'high', 'max'] as const

const IMAGE_PLACEHOLDER = '[image omitted: Zerobounds models accept text only]'

function text(blocks: readonly ContentBlock[], separator = '\n'): string {
  const parts: string[] = []
  for (const block of blocks) {
    if (block.type === 'text') { if (block.text.length > 0) parts.push(block.text) }
    else if (block.type === 'image') parts.push(IMAGE_PLACEHOLDER)
  }
  return parts.join(separator)
}

/** Assistant history arguments the API cannot parse are replaced by `{}`; the durable log keeps the original. */
function wireArguments(raw: string): string {
  try {
    JSON.parse(raw)
    return raw
  } catch (_invalidHistoryJson) {
    return '{}'
  }
}

/**
 * Serialize one request.
 * @param options - provider-neutral request.
 * @param defaultEffort - effort used when the request names none.
 * @param replayReasoning - send earlier reasoning back as `reasoning_content`.
 * @param backend - the chosen backend; `auto` (the default) sends no `backend` field.
 * @returns the JSON body.
 */
export function serialize(options: GenerateOptions<string>, defaultEffort: string, replayReasoning: boolean, backend: 'auto' | 'gpu' | 'tinker' = 'auto'): WireRequest {
  const messages: WireMessage[] = []
  if (options.system !== undefined && options.system.length > 0) messages.push({ role: 'system', content: options.system })
  const history: readonly RequestMessage[] = options.messages
  for (const message of history) {
    switch (message.role) {
      case 'system':
      case 'developer': {
        // Tool-change blocks need no wire form: every request declares the complete tool list.
        const content = text(message.content, '\n\n')
        if (content.length > 0) messages.push({ role: 'system', content })
        break
      }
      case 'user': {
        const content = text(message.content)
        if (content.length > 0) messages.push({ role: 'user', content })
        break
      }
      case 'assistant': {
        const content = text(message.content)
        const calls: WireToolCall[] = []
        let reasoning = ''
        for (const block of message.content) {
          if (block.type === 'tool-call') calls.push({ id: block.id, type: 'function', function: { name: block.name, arguments: wireArguments(block.arguments) } })
          else if (block.type === 'reasoning') reasoning += block.text
        }
        if (content.length === 0 && calls.length === 0) break
        messages.push({
          role: 'assistant',
          content: content.length > 0 ? content : null,
          ...replayReasoning && reasoning.length > 0 ? { reasoning_content: reasoning } : {},
          ...calls.length > 0 ? { tool_calls: calls } : {},
        })
        break
      }
      case 'tool': {
        const content = text(message.content)
        messages.push({ role: 'tool', tool_call_id: message.toolCallId, content: content.length > 0 ? content : '(no output)' })
        break
      }
      default:
        throw new LlmError(`Zerobounds cannot represent a ${(message as { role: string }).role} message`, 'UNSUPPORTED_CONTENT')
    }
  }
  if (messages.length === 0) throw new LlmError('Zerobounds request has no messages', 'INVALID_REQUEST')
  const effort = options.reasoningEffort ?? defaultEffort
  if (!(REASONING_EFFORTS as readonly string[]).includes(effort)) {
    throw new LlmError(`Zerobounds does not support reasoning effort "${effort}"`, 'UNSUPPORTED_REASONING_EFFORT')
  }
  if (options.maxTokens !== undefined && !(Number.isInteger(options.maxTokens) && options.maxTokens >= 1 && options.maxTokens <= 131_072)) {
    throw new LlmError('Zerobounds max_tokens must be a whole number from 1 to 131,072', 'UNSUPPORTED_OPTION')
  }
  const tools = options.tools?.map(tool => ({
    type: 'function' as const, function: { name: tool.name, description: tool.description, parameters: tool.parameters },
  }))
  return {
    model: options.model,
    messages,
    stream: true,
    stream_options: { include_usage: true },
    reasoning_effort: effort === 'off' ? false : effort as 'low' | 'high' | 'max',
    ...options.maxTokens === undefined ? {} : { max_tokens: options.maxTokens },
    ...options.temperature === undefined ? {} : { temperature: options.temperature },
    ...options.stop === undefined || options.stop.length === 0 ? {} : { stop: options.stop },
    ...backend === 'auto' ? {} : { backend },
    ...tools === undefined || tools.length === 0 ? {} : { tools },
  }
}
