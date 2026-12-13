import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LocalAttachmentStore from '@deepseek-ai/dsh-attachment-local'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createAssistantMessage, createToolResultMessage, LlmError, resolveRetryPolicy } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, ReasoningEffortId, StreamChunk, ToolCallId } from '@deepseek-ai/dsh-llm'
import { parseSessionLog } from '@deepseek-ai/dsh-llm-replay'

const sid = (id: string) => brandString<NonNullable<GenerateOptions['sessionId']>>(id)
import { ZeroboundsAdapter } from '../src/adapter.ts'
import type { AdapterDependencies } from '../src/adapter.ts'
import { SessionBudgets } from '../src/budget.ts'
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

function setup(key: string | null = KEY, extra: Partial<AdapterDependencies> = {}) {
  const usage = new UsageState('127.0.0.1', [80, 95])
  const links = new SessionLinks(undefined, { harness: 'test' })
  const connection = () => ({ baseURL: root, apiKey: async () => key ?? undefined })
  const adapter = new ZeroboundsAdapter({
    connection, providerName: 'Zerobounds', defaultEffort: 'low', replayReasoning: false, linkSessions: true,
    streamIdleTimeoutMs: 10_000, modelsMaxAgeMs: 60_000,
    retryPolicy: resolveRetryPolicy(undefined, 'test'), usage, links, afterReply: () => {}, ...extra,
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

const mockLog = async () => await (await fetch(`${root.replace('/api/v1', '')}/__mock/requests`)).json() as {
  requests: { path: string; headers: Record<string, string>; body: Record<string, unknown> }[]
  hangups: number
}
const requests = async () => (await mockLog()).requests
const mockState = (body: Record<string, unknown>) => fetch(`${root.replace('/api/v1', '')}/__mock/state`, { method: 'POST', body: JSON.stringify(body) })
const finishOf = (chunks: StreamChunk[]) => chunks.at(-1) as Extract<StreamChunk, { type: 'finish' }>

const snapshots = join(import.meta.dirname, '../../../../snapshots')

async function imageSetup() {
  const dshHome = await mkdtemp(join(tmpdir(), 'zb-vision-'))
  onTestFinished(() => rm(dshHome, { recursive: true, force: true }))
  const store = new LocalAttachmentStore(new Context(), { dshHome })
  const data = await readFile(join(snapshots, 'session/read-image/workspace/red.png'))
  const attachment = await store.saveImage({ data, mediaType: 'image/png' })
  const { adapter } = setup(KEY, { resolveAttachments: () => store })
  return {
    adapter, image: { type: 'image', attachment } as const,
    wireImage: { type: 'image_url', image_url: { url: `data:image/png;base64,${data.toString('base64')}` } },
  }
}

describe('zerobounds adapter against the mock API', () => {
  it('lists the latest alias first, then the models from GET /models', async () => {
    const { adapter } = setup()
    const models = await adapter.listModels('zerobounds')
    expect(models.map(m => m.id)).toEqual(['latest', 'calamari-soft-cupcake', 'calamari-quiet-acorn'])
    expect(models[0]!.name).toBe('Latest (calamari-soft-cupcake)')
    expect(models.map(m => m.inputModalities)).toEqual([['text', 'image'], ['text', 'image'], ['text']])
    expect((await adapter.resolveModel('zerobounds', 'calamari-quiet-acorn')).inputModalities).toEqual(['text'])
    const resolved = await adapter.resolveModel('zerobounds', 'latest')
    expect(resolved.inputModalities).toEqual(['text', 'image'])
    expect(resolved.context?.contextWindow).toBe(262144)
    expect(resolved.reasoning?.efforts.map(e => e.id)).toEqual(['off', 'low', 'high', 'max'])
    expect(resolved.reasoning?.defaultEffort).toBe('low')
  })

  it('replays the recorded SDK image prompt in order, including repeats, on a follow-up', async () => {
    const { adapter, wireImage } = await imageSetup()
    const events = parseSessionLog(await readFile(join(snapshots, 'sdk/inline-image-prompt/session.v4.jsonl'), 'utf8'))
    const prompt = events.find(event => event.type === 'user/message')
    const reply = events.find(event => event.type === 'assistant/message')
    if (!prompt || !reply) throw new Error('Expected an image turn in the recorded Session')
    const route = { provider: 'zerobounds', model: 'latest' }
    const call = await adapter.prepareCall(route.provider, route.model)
    await collect(call.stream({ ...route, messages: [prompt.data, reply.data.message, user('Which color?')] }))
    const sent = (await requests()).find(r => r.path.endsWith('/chat/completions'))!
    expect(sent.body.messages).toEqual([
      { role: 'user', content: [
        { type: 'text', text: 'Inspect these images, then reply with exactly ' },
        ...Array(6).fill(wireImage),
        { type: 'text', text: 'the single word DONE.' },
      ] },
      { role: 'assistant', content: 'DONE' },
      { role: 'user', content: 'Which color?' },
    ])
  })

  it('keeps tool results paired before sending their images in user content', async () => {
    const { adapter, image, wireImage } = await imageSetup()
    const route = { provider: 'zerobounds', model: 'calamari-soft-cupcake' }
    const first = brandString<ToolCallId>('first')
    const second = brandString<ToolCallId>('second')
    await collect(adapter.stream({ ...route, messages: [
      user('Compare'),
      createAssistantMessage({ source: route, content: [first, second].map(id => ({ type: 'tool-call', id, name: 'read', arguments: '{}' })) }),
      createToolResultMessage({ callId: first, isError: false, content: [image] }),
      createToolResultMessage({ callId: second, isError: false, content: [{ type: 'text', text: 'caption' }] }),
    ] }))
    const sent = (await requests()).find(r => r.path.endsWith('/chat/completions'))!
    expect((sent.body.messages as unknown[]).slice(2)).toEqual([
      { role: 'tool', tool_call_id: 'first', content: '(images follow)' },
      { role: 'tool', tool_call_id: 'second', content: 'caption' },
      { role: 'user', content: [{ type: 'text', text: expect.stringContaining('first') }, wireImage] },
    ])
  })

  it('counts occurrences across messages, excluding logged offloads, before posting', async () => {
    const { adapter, image, wireImage } = await imageSetup()
    const route = { provider: 'zerobounds', model: 'latest' }
    const ten = { role: 'user', content: Array.from({ length: 10 }, () => image) } as const
    const over = await failure(adapter.stream({ ...route, messages: [{ role: 'user', content: [image] }, ten] }))
    expect(over.failure).toMatchObject({ code: 'IMAGE_OFFLOAD_REQUIRED', offloadImages: 1 })
    await collect(adapter.stream({ ...route, messages: [{ role: 'user', content: [{ ...image, offloaded: true }] }, ten] }))
    const sent = (await requests()).filter(r => r.path.endsWith('/chat/completions'))
    expect(sent.map(r => r.body.messages)).toEqual([[
      { role: 'user', content: expect.stringContaining('image omitted') },
      { role: 'user', content: Array(10).fill(wireImage) },
    ]])
  })

  it('includes UTF-8 text and the entire JSON envelope in the 4 MiB budget', async () => {
    const { adapter, image } = await imageSetup()
    const route = { provider: 'zerobounds', model: 'latest' }
    const prompt = { role: 'user', content: [image, image] } as const
    const request = { ...route, messages: [user('é'), prompt] }
    await collect(adapter.stream(request))
    const sent = (await requests()).find(r => r.path.endsWith('/chat/completions'))!
    const free = 4 * 1024 * 1024 - Buffer.byteLength(JSON.stringify(sent.body))
    const over = user('é'.repeat(1 + Math.floor(free / 2)) + 'xx')
    const error = await failure(adapter.stream({ ...route, messages: [over, prompt] }))
    expect(error.failure).toMatchObject({ code: 'IMAGE_OFFLOAD_REQUIRED', offloadImages: 1 })
  })

  it('does not post image data to text-only models or continue with an unreadable attachment', async () => {
    const { adapter, image } = await imageSetup()
    const request: GenerateOptions = { provider: 'zerobounds', model: 'calamari-quiet-acorn', messages: [{ role: 'user', content: [image] }] }
    expect((await failure(adapter.stream(request))).code).toBe('UNSUPPORTED_CONTENT')
    const missing = { ...image, attachment: { ...image.attachment, attachmentId: brandString<typeof image.attachment.attachmentId>(`sha256:${'0'.repeat(64)}`) } }
    const error = await failure(adapter.stream({ ...request, model: 'latest', messages: [{ role: 'user', content: [missing] }] }))
    expect(error.code).toBe('INVALID_REQUEST')
    expect((await requests()).filter(r => r.path.endsWith('/chat/completions'))).toEqual([])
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
    expect(error.message).toMatch(/^You've used all of your 5-hour limit\. It resets in 4h \(\w{3} \d+ \w{3} \d\d:\d\d UTC\)\./u)
    expect(error.message).toContain('You have 1 banked reset: run /usage-reset')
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

  it('reads a finished reply to the end instead of hanging up on the server', async () => {
    const { adapter } = setup()
    const chunks = await collect(adapter.stream({ provider: 'zerobounds', model: 'latest', messages: [user('MOCK_LINGER hi')], sessionId: sid('s-linger') }))
    expect(chunks.at(-1)?.type).toBe('finish')
    // The body stays open 300 ms after [DONE]; give the drain time to see it close.
    await new Promise(resolve => setTimeout(resolve, 600))
    expect((await mockLog()).hangups).toBe(0)
  })

  it('still drops the connection when the caller cancels mid-reply', async () => {
    const { adapter } = setup()
    const abort = new AbortController()
    const stream = adapter.stream({ provider: 'zerobounds', model: 'latest', messages: [user('MOCK_LINGER hi')], signal: abort.signal })
    for await (const chunk of stream) { if (chunk.type === 'text-delta') break }
    await new Promise(resolve => setTimeout(resolve, 400))
    expect((await mockLog()).hangups).toBe(1)
  })

  it('records X-ZB-Served-By in the reply only when the server sends it (staff)', async () => {
    const plain = finishOf(await collect(setup().adapter.stream({ provider: 'zerobounds', model: 'latest', messages: [user('hi')] })))
    expect(plain.replayState).toBeUndefined()
    await mockState({ staff: true, servedBy: 'tinker:fallback' })
    const budget = new SessionBudgets({ maxPromptTokens: 0, maxRequests: 0, maxConcurrent: 0 }, undefined)
    const staff = finishOf(await collect(setup(KEY, { budget }).adapter.stream({ provider: 'zerobounds', model: 'latest', messages: [user('hi')], sessionId: sid('s-staff') })))
    expect(staff.replayState).toEqual({ response: { servedBy: 'tinker:fallback' } })
    const meter = budget.meter('s-staff')
    expect(meter).toMatchObject({ requests: 1, servedBy: { 'tinker:fallback': 1 }, running: 0 })
    expect(meter.promptTokens).toBeGreaterThan(0)
    expect(meter.line).toMatch(/ tokens in 1 request \(Tinker 1 \(1 fallback\)\)$/u)
  })

  it('sends the chosen backend and explains refusals', async () => {
    const { adapter } = setup(KEY, { backend: () => 'gpu' })
    const denied = await failure(adapter.stream({ provider: 'zerobounds', model: 'latest', messages: [user('hi')] }))
    expect(denied.code).toBe('INVALID_REQUEST')
    expect(denied.message).toContain('Only Zerobounds staff')
    await mockState({ staff: true })
    expect(await adapter.modelBackends()).toEqual({ 'calamari-soft-cupcake': ['tinker', 'gpu'], 'latest': ['tinker', 'gpu'], 'calamari-quiet-acorn': ['tinker'] })
    await collect(adapter.stream({ provider: 'zerobounds', model: 'latest', messages: [user('hi')] }))
    const sent = (await requests()).filter(r => r.path === '/api/v1/chat/completions')
    expect(sent.map(r => r.body.backend)).toEqual(['gpu', 'gpu'])
    const unavailable = await failure(adapter.stream({ provider: 'zerobounds', model: 'calamari-quiet-acorn', messages: [user('hi')] }))
    expect(unavailable.code).toBe('MODEL_UNSUPPORTED')
    expect(unavailable.message).toContain("isn't on our GPUs")
    await collect(setup().adapter.stream({ provider: 'zerobounds', model: 'latest', messages: [user('auto')] }))
    expect((await requests()).at(-1)!.body).not.toHaveProperty('backend')
  })

  it('waits out too_many_running inside one call, outside the retry budget', async () => {
    const { adapter } = setup()
    const chunks = await collect(adapter.stream({ provider: 'zerobounds', model: 'latest', messages: [user('MOCK_BUSY')] }))
    expect(chunks.at(-1)?.type).toBe('finish')
    expect((await requests()).filter(r => r.path === '/api/v1/chat/completions')).toHaveLength(3)
  })

  it('stops at key_hourly_budget with the time it frees up, without a retry delay', async () => {
    const { adapter } = setup()
    const error = await failure(adapter.stream({ provider: 'zerobounds', model: 'latest', messages: [user('MOCK_HOURLY')] }))
    expect(error.code).toBe('QUOTA')
    expect(error.message).toMatch(/^This key has used its hourly token budget\. It frees up in 30m \(\w{3} \d+ \w{3} \d\d:\d\d UTC\)\.$/u)
    expect(error.failure.providerRetryAfterMs).toBeUndefined()
  })

  it('pauses a chat at its allowance and goes on when the person says so', async () => {
    const asked: string[] = []
    const budget = new SessionBudgets({ maxPromptTokens: 0, maxRequests: 1, maxConcurrent: 0 }, async (rootId, meter) => {
      asked.push(`${rootId}: ${meter.requests}`)
      return 'continue'
    })
    const { adapter } = setup(KEY, { budget, rootSession: id => id.replace(/-child$/u, '') })
    await collect(adapter.stream({ provider: 'zerobounds', model: 'latest', messages: [user('one')], sessionId: sid('chat') }))
    await collect(adapter.stream({ provider: 'zerobounds', model: 'latest', messages: [user('two')], sessionId: sid('chat-child') }))
    expect(asked).toEqual(['chat: 1'])
    expect(budget.meter('chat').requests).toBe(2)
    expect(budget.meter('chat').limits.requests).toBe(2)
  })
})
