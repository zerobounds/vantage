/**
 * Harness request history to the OpenAI chat-completions body the Zerobounds
 * API accepts. Images travel only in user content, never in tool replies.
 * @module @deepseek-ai/dsh-zerobounds/serialize
 */

import type { AttachmentId, ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { contentHasImage, LlmError, offloadedImageText, projectOffloadedImages, requiredImageOffload } from '@deepseek-ai/dsh-llm'
import type { ContentBlock, GenerateOptions, RequestMessage } from '@deepseek-ai/dsh-llm'

/** Maximum UTF-8 bytes in the complete request, including history and tool declarations. */
export const MAX_REQUEST_BYTES = 4 * 1024 * 1024
/** Maximum image occurrences across all messages in one chat request. */
export const MAX_IMAGES = 10

type UserPart = { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }

/** One OpenAI chat message as sent. */
export type WireMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string | UserPart[] }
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

function text(blocks: readonly ContentBlock[], separator = '\n'): string {
  const parts: string[] = []
  for (const block of blocks) {
    if (block.type === 'text' && block.text.length > 0) parts.push(block.text)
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
 * Serialize once so the size check and any repeated HTTP attempts use identical UTF-8 bytes.
 * @param options - provider-neutral request.
 * @param defaultEffort - effort used when the request names none.
 * @param replayReasoning - send earlier reasoning back as `reasoning_content`.
 * @param backend - the chosen backend; `auto` (the default) sends no `backend` field.
 * @param images - inline data URLs for retained images, keyed by durable attachment id.
 * @returns the JSON body, or a structured failure if image offload is needed.
 */
export function serialize(
  options: GenerateOptions<string>, defaultEffort: string, replayReasoning: boolean,
  backend: 'auto' | 'gpu' | 'tinker', images?: ReadonlyMap<AttachmentId, string>,
): string {
  let inlineBytes = 0
  function imageUrl(ref: ImageAttachmentRef): string {
    const url = images?.get(ref.attachmentId)
    if (url === undefined) throw new LlmError('Missing Zerobounds request image. Reattach the image.', 'INVALID_REQUEST')
    return url
  }
  function imagePart(ref: ImageAttachmentRef): UserPart {
    const url = imageUrl(ref)
    inlineBytes += url.length
    return { type: 'image_url', image_url: { url } }
  }
  let toolImages: UserPart[] | undefined
  const messages: WireMessage[] = []
  if (options.system !== undefined && options.system.length > 0) messages.push({ role: 'system', content: options.system })
  const history: readonly RequestMessage[] = images === undefined
    ? options.messages
    : projectOffloadedImages(options.messages, offloadedImageText)
  for (const message of history) {
    // Keep parallel tool replies together. The API accepts images only in user messages.
    if (toolImages !== undefined && message.role !== 'tool') {
      messages.push({ role: 'user', content: toolImages })
      toolImages = undefined
    }
    if (message.role !== 'user' && message.role !== 'tool' && contentHasImage(message.content)) {
      throw new LlmError(`Zerobounds cannot send images in ${message.role} messages.`, 'UNSUPPORTED_CONTENT')
    }
    switch (message.role) {
      case 'system':
      case 'developer': {
        // Tool-change blocks need no wire form: every request declares the complete tool list.
        const content = text(message.content, '\n\n')
        if (content.length > 0) messages.push({ role: 'system', content })
        break
      }
      case 'user': {
        if (contentHasImage(message.content)) {
          const content: UserPart[] = []
          for (const block of message.content) {
            if (block.type === 'text' && block.text.length > 0) content.push({ type: 'text', text: block.text })
            else if (block.type === 'image') content.push(imagePart(block.attachment))
          }
          messages.push({ role: 'user', content })
          break
        }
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
        const hasImages = contentHasImage(message.content)
        if (hasImages) {
          toolImages ??= []
          toolImages.push({ type: 'text', text: `Images returned by tool call ${JSON.stringify(message.toolCallId)}:` })
          for (const block of message.content) {
            if (block.type === 'image') toolImages.push(imagePart(block.attachment))
          }
        }
        messages.push({ role: 'tool', tool_call_id: message.toolCallId, content: content || (hasImages ? '(images follow)' : '(no output)') })
        break
      }
      default:
        throw new LlmError(`Zerobounds cannot represent a ${(message as { role: string }).role} message`, 'UNSUPPORTED_CONTENT')
    }
  }
  if (toolImages !== undefined) messages.push({ role: 'user', content: toolImages })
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
  const request: WireRequest = {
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
  const body = JSON.stringify(request)
  if (images !== undefined) {
    const excess = Buffer.byteLength(body) - MAX_REQUEST_BYTES
    if (excess > 0) {
      if (excess >= inlineBytes) {
        throw new LlmError('The conversation leaves no space for images in 4 MiB. Compact it and retry.', 'CONTEXT_WINDOW_EXCEEDED')
      }
      // URLs are already encoded ASCII. Each occurrence occupies its full length, even on a cache hit.
      const offloadImages = requiredImageOffload(history, { representation: 'raw', maxBytes: inlineBytes - excess },
        block => imageUrl(block.attachment).length)
      throw new LlmError('Zerobounds image request exceeds 4 MiB.', 'IMAGE_OFFLOAD_REQUIRED', { offloadImages })
    }
  }
  return body
}
