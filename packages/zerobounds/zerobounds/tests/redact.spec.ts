/** Tool results are scrubbed of stored credentials and Zerobounds keys before they are committed. */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime from '@deepseek-ai/dsh-llm'
import { CREDENTIALS_FILENAME, writeStoredRef } from '@deepseek-ai/dsh-credentials-local'
import type { PostToolDecision, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import * as Zerobounds from '../src/index.ts'
import { REDACTED, redactJson, redactText } from '../src/redact.ts'

const STORED = 'zbt_stored_secret_value_000000000000'
const OTHER = 'ghp_some_other_provider_token_123456'
let home = ''

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'zb-redact-home-'))
  vi.stubEnv('DSH_HOME', home)
})
afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(home, { recursive: true, force: true })
})

describe('redactText', () => {
  it('replaces the given secrets and anything shaped like a Zerobounds key', () => {
    expect(redactText(`a ${OTHER} b zbt_AbCdEfGhIjKlMnOpQrStUv_- c`, [OTHER])).toBe(`a ${REDACTED} b ${REDACTED} c`)
    expect(redactText('zbt_short', [])).toBe('zbt_short')
  })

  it('scrubs nested JSON and says whether anything changed', () => {
    expect(redactJson({ out: [{ text: `key=${STORED}` }], n: 1 }, [])).toEqual({ value: { out: [{ text: `key=${REDACTED}` }], n: 1 }, changed: true })
    const clean = { a: 'b' }
    expect(redactJson(clean, [])).toEqual({ value: clean, changed: false })
  })
})

describe('tools/post-execute redaction', () => {
  async function decide(result: ToolExecutionResult): Promise<PostToolDecision> {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(Zerobounds, Zerobounds.Config())
    const exec = { name: 'bash', arguments: {} } as never
    return ctx.waterfall('tools/post-execute', exec, result, () => Promise.resolve<PostToolDecision>({ kind: 'accept' }))
  }

  it('scrubs every stored credential value, but not the recorded origin', async () => {
    const file = join(home, CREDENTIALS_FILENAME)
    await writeStoredRef(file, 'OTHER_TOKEN', OTHER)
    await writeStoredRef(file, 'ZEROBOUNDS_API_KEY_ORIGIN', 'https://chat.zerobounds.org')
    const decision = await decide({
      isError: false,
      value: { stdout: `${OTHER} at https://chat.zerobounds.org` },
      content: [{ type: 'text', text: `${OTHER} at https://chat.zerobounds.org` }],
    })
    expect(decision).toEqual({ kind: 'accept', value: { stdout: `${REDACTED} at https://chat.zerobounds.org` } })
  })

  it('scrubs a failed result\'s content', async () => {
    const decision = await decide({ isError: true, error: { message: 'x' }, content: [{ type: 'text', text: `failed: ${STORED}` }] })
    expect(decision).toEqual({ kind: 'accept', content: [{ type: 'text', text: `failed: ${REDACTED}` }] })
  })

  it('leaves a clean result alone', async () => {
    expect(await decide({ isError: false, value: 'ok', content: [{ type: 'text', text: 'ok' }] })).toEqual({ kind: 'accept' })
  })
})
