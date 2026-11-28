import { spawn, type ChildProcess } from 'node:child_process'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import { LlmError, resolveRetryPolicy } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, ReasoningEffortId, StreamChunk } from '@deepseek-ai/dsh-llm'

const sid = (id: string) => brandString<NonNullable<GenerateOptions['sessionId']>>(id)
import { ZeroboundsAdapter } from '../src/adapter.ts'
import { zbJson } from '../src/api.ts'
import { SessionLinks } from '../src/sessions.ts'
import { statusLine, usageReport } from '../src/format.ts'
import { UsageState } from '../src/usage.ts'

const KEY = 'zbt_test_key'
let server: ChildProcess
let root = ''

beforeAll(async () => {
  server = spawn(process.execPath, [join(import.meta.dirname, '../../../../tools/zerobounds-mock/server.mjs'), '--port', '0', '--key', KEY], {
    stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env, ZB_MOCK_RETRY_AFTER: '1' },
  })
  root = await new Promise<string>((resolve, reject) => {
    server.once('error', reject)
    server.stdout!.on('data', (data: Buffer) => {
      const match = /listening on (\S+)/u.exec(data.toString())
      if (match) resolve(match[1]!)
    })
  })
})
afterAll(() => { server.kill() })
beforeEach(async () => { await fetch(`${root.replace('/api/v1', '')}/__mock/reset`, { method: 'POST' }) })

function setup(key: string | null = KEY) {
  const usage = new UsageState('127.0.0.1', [80, 95])
  const links = new SessionLinks(undefined, { harness: 'test' })
  const connection = () => ({ baseURL: root, apiKey: async () => key ?? undefined })
  const adapter = new ZeroboundsAdapter({
    connection, providerName: 'Zerobounds', defaultEffort: 'low', replayReasoning: false, linkSessions: true,
    streamIdleTimeoutMs: 10_000, modelsMaxAgeMs: 60_000,
    retryPolicy: resolveRetryPolicy(undefined, 'test'), usage, links, afterReply: () => {},
  })
  return { adapter, usage, links, connection }
}

function user(text: string): GenerateOptions<string>['messages'][number] {
  return { role: 'user', content: [{ type: 'text', text }] }
}

async function collect(stream: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
  const out: StreamChunk[] = []
  for await (const chunk of stream) out.push(chunk)
  return out
}

async function failure(stream: AsyncIterable<StreamChunk>): Promise<LlmError> {
  try { await collect(stream) } catch (error) { if (error instanceof LlmError) return error; throw error }
  throw new Error('expected a failure')
}

const requests = async () => (await (await fetch(`${root.replace('/api/v1', '')}/__mock/requests`)).json() as {
  requests: { path: string; headers: Record<string, string>; body: Record<string, unknown> }[]
}).requests

describe('zerobounds adapter against the mock API', () => {
  it('lists the latest alias first, then the models from GET /models', async () => {
    const { adapter } = setup()
    const models = await adapter.listModels('zerobounds')
    expect(models.map(m => m.id)).toEqual(['latest', 'calamari-soft-cupcake', 'calamari-quiet-acorn'])
    expect(models[0]!.name).toBe('Latest (calamari-soft-cupcake)')
    const resolved = await adapter.resolveModel('zerobounds', 'latest')
    expect(resolved.context?.contextWindow).toBe(262144)
    expect(resolved.reasoning?.efforts.map(e => e.id)).toEqual(['off', 'low', 'high', 'max'])
    expect(resolved.reasoning?.defaultEffort).toBe('low')
  })

  it('streams reasoning and text, then usage before finish, and records usage headers', async () => {
    const { adapter, usage } = setup()
    const chunks = await collect(adapter.stream({ provider: 'zerobounds', model: 'latest', messages: [user('hello there')], sessionId: sid('s1') }))
    const types = chunks.map(c => c.type)
    expect(types.at(-1)).toBe('finish')
    expect(types.at(-2)).toBe('usage')
    const ends = chunks.filter(c => c.type === 'block-end').map(c => (c as Extract<StreamChunk, { type: 'block-end' }>).block)
    expect(ends).toEqual([
      { type: 'reasoning', text: 'The user wants a short reply.' },
      { type: 'text', text: 'Mock reply to: hello there' },
    ])
    const snapshot = usage.snapshot()
    expect(snapshot.session?.limit).toBe(1_000_000)
    expect(snapshot.lastTurn?.totalTokens).toBeGreaterThan(0)
    expect(statusLine(snapshot)).toMatch(/^zb · 5h 0% \(4h\) · week 0% \(5d\) · key 0%$/u)
    const sent = (await requests()).filter(r => r.path === '/api/v1/chat/completions')
    expect(sent[0]!.body.reasoning_effort).toBe('low')
    expect(sent[0]!.body.stream).toBe(true)
    expect(sent[0]!.headers.session).toMatch(/^ses_/u)
    expect(JSON.stringify(sent)).not.toContain(KEY)
  })

  it('keeps one server session per harness session', async () => {
    const { adapter } = setup()
    await collect(adapter.stream({ provider: 'zerobounds', model: 'latest', messages: [user('one')], sessionId: sid('s1') }))
    await collect(adapter.stream({ provider: 'zerobounds', model: 'latest', messages: [user('two')], sessionId: sid('s1') }))
    await collect(adapter.stream({ provider: 'zerobounds', model: 'latest', messages: [user('three')], sessionId: sid('s2') }))
    const sent = await requests()
    expect(sent.filter(r => r.path === '/api/v1/start-session')).toHaveLength(2)
    const sessions = sent.filter(r => r.path === '/api/v1/chat/completions').map(r => r.headers.session)
    expect(sessions[0]).toBe(sessions[1])
    expect(sessions[2]).not.toBe(sessions[0])
  })

  it('streams a tool call, then serializes the tool result on the next request', async () => {
    const { adapter } = setup()
    const tools = [{ name: 'read', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string' } } } }]
    const first = await collect(adapter.stream({ provider: 'zerobounds', model: 'latest', tools, messages: [user('MOCK_TOOL:read:{"path":"README.md"}')] }))
    const call = first.filter(c => c.type === 'block-end').map(c => (c as Extract<StreamChunk, { type: 'block-end' }>).block).find(b => b.type === 'tool-call')
    expect(call).toMatchObject({ type: 'tool-call', name: 'read', arguments: '{"path":"README.md"}' })
    expect(first.at(-1)).toEqual({ type: 'finish', reason: { kind: 'tool-calls' } })
    const id = (call as { id: string }).id
    const second = await collect(adapter.stream({
      provider: 'zerobounds', model: 'latest', tools,
      messages: [
        user('MOCK_TOOL:read:{"path":"README.md"}'),
        { role: 'assistant', id: brandString('m1'), source: { kind: 'model', provider: 'zerobounds', model: 'latest' }, content: [{ type: 'tool-call', id: brandString(id), name: 'read', arguments: '{"path":"README.md"}' }] },
        { role: 'tool', id: brandString('m2'), source: { kind: 'tool', callId: brandString(id) }, toolCallId: brandString(id), content: [{ type: 'text', text: 'hello world' }] },
      ] as GenerateOptions<string>['messages'],
    }))
    const text = second.filter(c => c.type === 'block-end').map(c => (c as Extract<StreamChunk, { type: 'block-end' }>).block).find(b => b.type === 'text')
    expect(text).toEqual({ type: 'text', text: 'The tool returned 11 characters of output.' })
    const sent = (await requests()).filter(r => r.path === '/api/v1/chat/completions').at(-1)!
    expect(sent.body.tools).toEqual([{ type: 'function', function: tools[0] }])
    expect((sent.body.messages as unknown[]).slice(1)).toEqual([
      { role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name: 'read', arguments: '{"path":"README.md"}' } }] },
      { role: 'tool', tool_call_id: id, content: 'hello world' },
    ])
  })

  it('maps reasoning effort off to reasoning_effort false', async () => {
    const { adapter } = setup()
    await collect(adapter.stream({ provider: 'zerobounds', model: 'latest', reasoningEffort: brandString<ReasoningEffortId>('off'), messages: [user('hi')] }))
    const sent = (await requests()).filter(r => r.path === '/api/v1/chat/completions').at(-1)!
    expect(sent.body.reasoning_effort).toBe(false)
  })

  it('reports a rejected key as AUTH with a login hint', async () => {
    const { adapter } = setup('zbt_wrong')
    const error = await failure(adapter.stream({ provider: 'zerobounds', model: 'latest', messages: [user('hi')] }))
    expect(error.code).toBe('AUTH')
    expect(error.message).toContain('zb login')
    expect(error.message).not.toContain('zbt_wrong')
  })

  it('reports a missing key as MISSING_CREDENTIAL', async () => {
    const { adapter } = setup(null)
    const error = await failure(adapter.stream({ provider: 'zerobounds', model: 'latest', messages: [user('hi')] }))
    expect(error.code).toBe('MISSING_CREDENTIAL')
  })

  it('reports quota exhaustion with the reset time and marks the window used up', async () => {
    const { adapter, usage } = setup()
    const error = await failure(adapter.stream({ provider: 'zerobounds', model: 'latest', messages: [user('MOCK_QUOTA')] }))
    expect(error.code).toBe('QUOTA')
    expect(error.message).toMatch(/You've used all of your 5-hour limit\. It resets in 4h \(\w{3} \d+ \w{3} \d\d:\d\d UTC\)\. You have 1 banked reset: run \/usage-reset/u)
    expect(usage.snapshot().level).toBe('exhausted')
  })

  it('classifies rate limits and warming GPUs as retryable with Retry-After', async () => {
    const { adapter } = setup()
    const rate = await failure(adapter.stream({ provider: 'zerobounds', model: 'latest', messages: [user('MOCK_RATE')] }))
    expect(rate.code).toBe('RATE_LIMIT')
    expect(rate.failure.providerRetryAfterMs).toBe(1000)
    const capacity = await failure(adapter.stream({ provider: 'zerobounds', model: 'latest', messages: [user('MOCK_CAPACITY')] }))
    expect(capacity.code).toBe('SERVER')
    expect(capacity.failure.status).toBe(503)
    expect(capacity.failure.providerRetryAfterMs).toBe(1000)
    expect(capacity.message).toContain('GPUs are warming up')
    const policy = adapter.providerRetryPolicy('zerobounds')
    expect(policy.mode === 'normal' ? policy.retryableCodes : []).toEqual(expect.arrayContaining(['RATE_LIMIT', 'SERVER']))
  })

  it('reports model_unavailable_in_region with a fix', async () => {
    const { adapter } = setup()
    const error = await failure(adapter.stream({ provider: 'zerobounds', model: 'latest', messages: [user('MOCK_REGION')] }))
    expect(error.code).toBe('MODEL_UNSUPPORTED')
    expect(error.message).toContain('Use Latest')
  })

  it('handles the safety tool ending a conversation', async () => {
    const { adapter, links } = setup()
    const ended = await collect(adapter.stream({ provider: 'zerobounds', model: 'latest', messages: [user('MOCK_END')], sessionId: sid('s-end') }))
    expect(ended.at(-1)).toEqual({ type: 'finish', reason: { kind: 'stop' } })
    expect((await links.get('s-end'))?.ended).toBe(true)
    const next = await failure(adapter.stream({ provider: 'zerobounds', model: 'latest', messages: [user('again')], sessionId: sid('s-end') }))
    expect(next.code).toBe('CONTENT_REFUSED')
    expect(next.message).toContain('The model ended this conversation')
  })

  it('surfaces a mid-stream error chunk as a retryable server failure', async () => {
    const { adapter } = setup()
    const error = await failure(adapter.stream({ provider: 'zerobounds', model: 'latest', messages: [user('MOCK_STREAM_ERROR')] }))
    expect(error.code).toBe('SERVER')
  })

  it('formats the full /usage report from GET /usage', async () => {
    const { usage, connection } = setup()
    await fetch(`${root.replace('/api/v1', '')}/__mock/state`, { method: 'POST', body: JSON.stringify({ sessionUsed: 860_000, weeklyUsed: 1_870_410, keyUsed: 51_200 }) })
    const warnings: string[] = []
    usage.onWarning(w => warnings.push(`${w.level}: ${w.message}`))
    usage.applyReport(await zbJson(connection(), '/usage'))
    const snapshot = usage.snapshot()
    expect(snapshot.level).toBe('warn')
    expect(warnings).toEqual(['warn: You\'ve used 86% of your 5-hour limit; resets in 4h.'])
    const report = usageReport(snapshot)
    expect(report).toContain('5-hour window  860,000 / 1,000,000 tokens')
    expect(report).toContain('This API key   51,200 / 200,000 tokens per day')
    expect(report).toContain('Banked resets  1  (run /usage-reset to spend one)')
    await fetch(`${root.replace('/api/v1', '')}/__mock/state`, { method: 'POST', body: JSON.stringify({ sessionUsed: 960_000 }) })
    usage.applyReport(await zbJson(connection(), '/usage'))
    expect(usage.snapshot().level).toBe('critical')
    expect(warnings[1]).toBe('critical: You\'ve used 96% of your 5-hour limit; resets in 4h.')
  })
})
