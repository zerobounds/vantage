/**
 * Secret redaction for tool results: before a result is logged in the
 * session, shown in the UI or sent to the model, every value held in the
 * Harness credential store, the Zerobounds key from the environment, and
 * anything shaped like a Zerobounds key (`zbt_…`) is replaced. The sandbox
 * keeps confined commands from reading the store; this catches what a
 * command or tool still printed (an unconfined, approved command, a key
 * pasted into a file).
 * @module @deepseek-ai/dsh-zerobounds/redact
 */

import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { CREDENTIALS_FILENAME, parseCredentialsDocument } from '@deepseek-ai/dsh-credentials-local'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { launchEnvironmentOf } from '@deepseek-ai/dsh-launch-environment'
import type { PostToolDecision } from '@deepseek-ai/dsh-tools'

/** What a redacted secret reads as. */
export const REDACTED = '[redacted credential]'

/** A Zerobounds API key, wherever it appears. */
const KEY_PATTERN = /zbt_[A-Za-z0-9_-]{20,}/gu

/** Stored values shorter than this are not secrets worth matching (flags, versions). */
const MIN_SECRET_LENGTH = 8

/** Whether a stored value is an address rather than a secret (the key's recorded origin, endpoint URLs). */
function isAddress(value: string): boolean {
  return /^https?:\/\/[^\s]*$/u.test(value)
}

/** Every string leaf of a JSON-like value. */
function strings(value: unknown, into: string[]): void {
  if (typeof value === 'string') into.push(value)
  else if (Array.isArray(value)) for (const item of value) strings(item, into)
  else if (typeof value === 'object' && value !== null) for (const item of Object.values(value)) strings(item, into)
}

/**
 * Replace each secret, and anything shaped like a Zerobounds key, in a text.
 * @param text - the text to scrub.
 * @param secrets - exact values to replace, longest first.
 * @returns the scrubbed text.
 */
export function redactText(text: string, secrets: readonly string[]): string {
  let out = text
  for (const secret of secrets) if (out.includes(secret)) out = out.split(secret).join(REDACTED)
  return out.replace(KEY_PATTERN, REDACTED)
}

/**
 * Scrub every string of a JSON value.
 * @param value - the value.
 * @param secrets - exact values to replace, longest first.
 * @returns the scrubbed copy and whether anything changed.
 */
export function redactJson<T>(value: T, secrets: readonly string[]): { value: T; changed: boolean } {
  let changed = false
  const walk = (node: unknown): unknown => {
    if (typeof node === 'string') {
      const next = redactText(node, secrets)
      if (next !== node) changed = true
      return next
    }
    if (Array.isArray(node)) return node.map(walk)
    if (typeof node === 'object' && node !== null) return Object.fromEntries(Object.entries(node).map(([key, item]) => [key, walk(item)]))
    return node
  }
  const next = walk(value) as T
  return { value: changed ? next : value, changed }
}

/** The secret values to redact, read from the credential store when it changes. */
export class SecretSet {
  private cache: { file: string; mtimeMs: number; size: number; values: string[] } | undefined

  /**
   * @param ctx - context providing the launch environment.
   * @param keyRef - the API key's credential reference.
   */
  constructor(private readonly ctx: Context, private readonly keyRef: string) {}

  /**
   * The current secrets, longest first.
   * @returns the stored reference values and record strings that are secrets, and the environment key.
   */
  async values(): Promise<string[]> {
    const file = join(resolveDshHome(), CREDENTIALS_FILENAME)
    let stored: string[] = []
    try {
      const info = await stat(file)
      if (this.cache?.file === file && this.cache.mtimeMs === info.mtimeMs && this.cache.size === info.size) {
        stored = this.cache.values
      } else {
        const document = parseCredentialsDocument(await readFile(file, 'utf8'), file)
        const leaves: string[] = [...document.refs.values()]
        for (const record of document.records.values()) strings(record, leaves)
        stored = leaves
        this.cache = { file, mtimeMs: info.mtimeMs, size: info.size, values: stored }
      }
    } catch {
      // No store, or an unreadable one: only the environment key and the key pattern apply.
      stored = []
    }
    let fromEnv: string | undefined
    try { fromEnv = launchEnvironmentOf(this.ctx).getFrom(this.keyRef, ['process', 'user-env'])?.value } catch { fromEnv = undefined }
    const all = [...stored, ...fromEnv === undefined ? [] : [fromEnv]]
      .map(value => value.trim())
      .filter(value => value.length >= MIN_SECRET_LENGTH && !isAddress(value))
    return [...new Set(all)].sort((a, b) => b.length - a.length)
  }
}

/**
 * Redact every tool result before the registry commits it (`tools/post-execute`):
 * the decision the rest of the chain made is scrubbed, or, when it accepts the
 * result unchanged, the result's value (re-rendered by the tool) or content.
 * @param ctx - the plugin context the listener belongs to.
 * @param keyRef - the API key's credential reference.
 */
export function installToolResultRedaction(ctx: Context, keyRef: string): void {
  const secrets = new SecretSet(ctx, keyRef)
  ctx.on('tools/post-execute', async (_exec, result, next): Promise<PostToolDecision> => {
    const decision = await next()
    const values = await secrets.values()
    if (decision.kind === 'block') {
      const feedback = redactJson(decision.feedback, values)
      return feedback.changed ? { ...decision, feedback: feedback.value } : decision
    }
    if (decision.value !== undefined) {
      const value = redactJson(decision.value, values)
      return value.changed ? { ...decision, value: value.value } : decision
    }
    if (decision.content !== undefined) {
      const content = redactJson(decision.content, values)
      return content.changed ? { ...decision, content: content.value } : decision
    }
    if (!result.isError) {
      const value = redactJson(result.value, values)
      const contexts = decision.additionalContexts === undefined ? {} : { additionalContexts: decision.additionalContexts }
      if (value.changed) return { kind: 'accept', value: value.value, ...contexts }
    }
    const content = redactJson(result.content, values)
    return content.changed ? { ...decision, content: content.value } : decision
  })
}
