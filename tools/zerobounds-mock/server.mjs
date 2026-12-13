#!/usr/bin/env node
/**
 * Local mock of the Zerobounds API (`/api/v1`) for tests and offline development.
 * It never forwards anything: every reply is scripted here, so no model or paid
 * inference is ever called.
 *
 * Usage: node tools/zerobounds-mock/server.mjs [--port 4319] [--key zbt_mock_key]
 * Base URL: http://127.0.0.1:<port>/api/v1
 *
 * Scripted triggers (anywhere in the last user message):
 *   MOCK_TOOL:<name>:<json-args>  call that tool once, then answer with the tool result size
 *                                 (for note_* tools, also the result's first 300 characters)
 *   MOCK_MEMORY_INDEX             answer with the note ids the request's memory index lists ("Memory index lists: a, b")
 *   MOCK_QUOTA                    429 quota_exceeded (5-hour window)
 *   MOCK_KEY_QUOTA                429 key_quota_exceeded
 *   MOCK_RATE                     429 rate_limit_exceeded once (Retry-After 1), then success
 *   MOCK_CAPACITY                 503 capacity_starting twice (Retry-After 1), then success
 *   MOCK_REGION                   400 model_unavailable_in_region
 *   MOCK_END                      the model ends the conversation (meta.conversation_ended)
 *   MOCK_STREAM_ERROR             error chunk mid-stream
 *   MOCK_BUSY                     429 too_many_running twice (Retry-After 1), then success
 *   MOCK_HOURLY                   429 key_hourly_budget (Retry-After 1800)
 *   MOCK_LINGER                   keep the body open 300 ms after [DONE] (counts client hang-ups)
 * Staff (POST /__mock/state {staff: true}): GET /me says staff, GET /models lists backends, replies carry
 * X-ZB-Served-By (state.servedBy, default gpu:dedicated), and the body field `backend` is accepted
 * (non-staff: 403 backend_not_allowed; `gpu` on a model without GPUs: 409 backend_unavailable).
 * Test controls (no auth): GET /__mock/requests (with hangups), {staff, servedBy} in POST /__mock/state, POST /__mock/reset, POST /__mock/state {sessionUsed, weeklyUsed, keyUsed, resetCredits, tooManyKeys, meName, meEmail}
 *   POST /__mock/state {announcements: [{id, tone, message, link}]} sets what GET /api/v1/announcements (no auth) lists
 *   POST /__mock/issue-key {client_name?}  mints a signed-in key without the browser (for UI tests); returns the token body
 * Keys: the `--key` key is a "pasted" key (GET /me answers 403 sign_in_required). Every key
 * /auth/token issues is a new "signed-in" key `zbt_signin_...` that works everywhere and gets
 * 200 from GET /me. Issued keys survive /__mock/reset for the life of the process.
 * Sign-in (`zb login`), like lib/harness-login.ts on the real server:
 *   POST /api/v1/auth/start, POST /api/v1/auth/token (no auth); each issues a new signed-in key.
 *   GET /connect/<token>?decision=approve|deny   stands in for the approval page: 302 to the loopback callback
 *   POST /__mock/device {user_code, decision}      approves or denies a device sign-in
 *   GET /connect/done                              the page the callback redirects to
 *   DELETE /api/v1/auth/key (Bearer)               revokes the request's key: 200 for a signed-in key, 403 sign_in_required for
 *                                                  the pasted key, 401 for an unknown one. Signing in again from the same
 *                                                  computer name revokes that name's earlier signed-in key, as the server does.
 *   GET /__mock/revoked                            how many keys DELETE /auth/key and re-sign-in revoked since the last reset
 *   ZB_MOCK_LOGIN_INTERVAL (seconds, default 5) and ZB_MOCK_LOGIN_TTL (seconds, default 600) tune the flow.
 */
import { createServer } from 'node:http'
import { createHash, randomBytes, randomUUID } from 'node:crypto'

const args = process.argv.slice(2)
const flag = (name, fallback) => {
  const at = args.indexOf(`--${name}`)
  return at >= 0 && args[at + 1] !== undefined ? args[at + 1] : fallback
}
const PORT = Number(flag('port', process.env.ZB_MOCK_PORT ?? '4319'))
const KEY = flag('key', process.env.ZB_MOCK_KEY ?? 'zbt_mock_key')
const RETRY_AFTER = Number(process.env.ZB_MOCK_RETRY_AFTER ?? '1')
const LOGIN_INTERVAL = Number(process.env.ZB_MOCK_LOGIN_INTERVAL ?? '5')
const LOGIN_TTL = Number(process.env.ZB_MOCK_LOGIN_TTL ?? '600')

const MODELS = [
  { id: 'calamari-soft-cupcake', object: 'model', created: 1795560000, owned_by: 'zerobounds', default: true, supports_vision: true, usage_weight: 1, context_window: 262144, max_output_tokens: 131072, backends: ['tinker', 'gpu'] },
  { id: 'calamari-quiet-acorn', object: 'model', created: 1795473600, owned_by: 'zerobounds', default: false, supports_vision: false, usage_weight: 0.5, context_window: 262144, max_output_tokens: 131072, backends: ['tinker'] },
]
const SESSION_LIMIT = 1_000_000
const WEEKLY_LIMIT = 5_000_000
const KEY_LIMIT = 200_000

function freshState() {
  const now = Date.now()
  return {
    sessionUsed: 0, weeklyUsed: 0, keyUsed: 0, resetCredits: 1,
    sessionStarted: new Date(now - 60 * 60_000).toISOString(),
    sessionResets: new Date(now + 4 * 60 * 60_000).toISOString(),
    weeklyStarted: new Date(now - 2 * 86_400_000).toISOString(),
    weeklyResets: new Date(now + 5 * 86_400_000).toISOString(),
    // Signed-in keys revoked since the last reset, by DELETE /auth/key and by a later sign-in from the same computer name.
    revoked: { byRequest: 0, bySignIn: 0 },
    logins: [], tooManyKeys: false, meName: 'Mock User', meEmail: 'mock.user@example.com', announcements: [],
    staff: false, servedBy: 'gpu:dedicated', hangups: 0, busyHits: 0,
    sessions: new Map(), rateHits: 0, capacityHits: 0, messageSeq: 4100, requests: [], resets: [{ id: 12, granted_at: new Date(now - 86_400_000).toISOString(), used_at: null }],
  }
}
let state = freshState()

const json = (res, status, body, headers = {}) => {
  res.writeHead(status, { 'content-type': 'application/json', 'x-request-id': randomUUID(), ...headers })
  res.end(JSON.stringify(body))
}
const TYPES = { 400: 'invalid_request_error', 401: 'authentication_error', 403: 'permission_error', 404: 'not_found_error', 409: 'conflict_error', 429: 'rate_limit_error' }
const error = (res, status, message, extra = {}, headers = {}) =>
  json(res, status, { error: { message, type: TYPES[status] ?? (status >= 500 ? 'api_error' : 'invalid_request_error'), code: null, param: null, ...extra } }, headers)

const windowOf = (limit, used, startedAt, resetsAt) => ({
  limit, used, remaining: Math.max(0, limit - used), percent_used: Math.round((used / limit) * 1000) / 10, started_at: startedAt, resets_at: resetsAt,
})
const usageBody = () => ({
  object: 'usage',
  account: {
    set_by: 'site default', unlimited: false,
    session: { window_hours: 5, ...windowOf(SESSION_LIMIT, state.sessionUsed, state.sessionStarted, state.sessionResets) },
    weekly: { window_days: 7, ...windowOf(WEEKLY_LIMIT, state.weeklyUsed, state.weeklyStarted, state.weeklyResets) },
    reset_credits: state.resetCredits,
  },
  api_key: { period: 'day', ...windowOf(KEY_LIMIT, state.keyUsed, new Date(new Date().setUTCHours(0, 0, 0, 0)).toISOString(), new Date(new Date().setUTCHours(24, 0, 0, 0)).toISOString()) },
})
const usageHeaders = () => {
  const out = {}
  const windows = [['Session', SESSION_LIMIT, state.sessionUsed, state.sessionResets], ['Weekly', WEEKLY_LIMIT, state.weeklyUsed, state.weeklyResets], ['Key', KEY_LIMIT, state.keyUsed, new Date(new Date().setUTCHours(24, 0, 0, 0)).toISOString()]]
  for (const [name, limit, used, resets] of windows) {
    out[`X-Usage-${name}-Limit`] = String(limit)
    out[`X-Usage-${name}-Remaining`] = String(Math.max(0, limit - used))
    out[`X-Usage-${name}-Resets-At`] = resets
  }
  return { ...out, 'X-RateLimit-Limit': '120', 'X-RateLimit-Remaining': '119', 'X-RateLimit-Reset': '60' }
}

async function readBody(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const text = Buffer.concat(chunks).toString('utf8')
  if (!text) return {}
  try { return JSON.parse(text) } catch { return null }
}

/** Keys issued by sign-in (`/auth/token`, `/__mock/issue-key`): key -> { name, prefix, expires_at }. */
const issuedKeys = new Map()

function requestKey(req) {
  const header = req.headers.authorization ?? ''
  return header.startsWith('Bearer ') ? header.slice(7) : (req.headers['api-key'] ?? req.headers['x-api-key'])
}

function authorized(req) {
  const key = requestKey(req)
  return key === KEY || issuedKeys.has(key)
}

function issueKey(clientName) {
  const name = `Harness on ${clientName}`
  for (const [key, info] of issuedKeys) {
    if (info.name === name) { issuedKeys.delete(key); state.revoked.bySignIn += 1 }
  }
  const apiKey = `zbt_signin_${randomBytes(18).toString('base64url')}`
  const issued = { name, prefix: apiKey.slice(0, 12), expires_at: new Date(Date.now() + 365 * 86_400_000).toISOString() }
  issuedKeys.set(apiKey, issued)
  return { object: 'api_key', api_key: apiKey, ...issued }
}

function me(req, res) {
  const key = issuedKeys.get(requestKey(req))
  if (key === undefined) {
    return error(res, 403, 'This key was pasted or set in the environment, so it has no profile. Sign in with zb login to see your account.', { code: 'sign_in_required' })
  }
  return json(res, 200, { object: 'user', name: state.meName, email: state.meEmail, staff: state.staff, key: { name: key.name, prefix: key.prefix, expires_at: key.expires_at } })
}

function textOf(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) return content.map(part => (part && typeof part.text === 'string' ? part.text : '')).join('')
  return ''
}

function record(req, body) {
  const headers = { ...req.headers }
  delete headers.authorization
  delete headers['api-key']
  delete headers['x-api-key']
  state.requests.push({ method: req.method, path: req.url, headers, body })
  if (state.requests.length > 200) state.requests.shift()
}

/**
 * The user's own words in the current turn: user messages after the last
 * assistant reply, without harness context (system reminders, time samples).
 */
function promptOf(messages) {
  const lastAssistant = messages.findLastIndex(m => m?.role === 'assistant')
  const turn = messages.slice(lastAssistant + 1).filter(m => m?.role === 'user').map(m => textOf(m.content))
  const own = turn.filter(t => !t.trimStart().startsWith('<system-reminder>') && !t.startsWith('Time sampled while'))
  if (own.length > 0) return own.join('\n')
  const all = messages.filter(m => m?.role === 'user').map(m => textOf(m.content)).filter(t => !t.trimStart().startsWith('<system-reminder>') && !t.startsWith('Time sampled while'))
  return all.at(-1) ?? ''
}

function chooseReply(body) {
  const messages = Array.isArray(body.messages) ? body.messages : []
  const prompt = promptOf(messages)
  // Harness context (system reminders such as the memory index) can follow tool results; it is not the user speaking.
  const lastUserIndex = messages.findLastIndex(m => m?.role === 'user' && !textOf(m.content).trimStart().startsWith('<system-reminder>'))
  const toolResults = messages.slice(lastUserIndex + 1).filter(m => m?.role === 'tool')
  const toolMatch = /MOCK_TOOL:([A-Za-z0-9_-]+):(\{.*?\})(?:\s|$)/s.exec(prompt)
  if (toolMatch && toolResults.length === 0) {
    return { reasoning: `The user wants me to call ${toolMatch[1]}.`, toolCall: { id: `call_${randomUUID().slice(0, 8)}`, name: toolMatch[1], arguments: toolMatch[2] } }
  }
  if (toolResults.length > 0) {
    const output = textOf(toolResults.at(-1).content)
    const quote = toolMatch?.[1]?.startsWith('note_') ? ` ${output.slice(0, 300)}` : ''
    return { reasoning: 'The tool returned; summarize.', content: `The tool returned ${output.length} characters of output.${quote}` }
  }
  if (prompt.includes('MOCK_MEMORY_INDEX')) {
    // Every memory index or update the conversation carries, as the harness injected it.
    const ids = []
    for (const message of messages) {
      const text = textOf(message?.content)
      for (const block of text.matchAll(/<memory-index>\n([\s\S]*?)<\/memory-index>/gu)) {
        for (const line of block[1].split('\n')) {
          const id = /^- ([a-z0-9-]+): /u.exec(line)?.[1]
          if (id !== undefined && !ids.includes(id)) ids.push(id)
        }
      }
    }
    return { reasoning: 'Report what the memory index lists.', content: ids.length === 0 ? 'Memory index: none' : `Memory index lists: ${ids.join(', ')}` }
  }
  if (prompt.includes('MOCK_END')) return { content: "I can't help build that, so I'm ending this conversation.", ended: true }
  if (prompt.includes('MOCK_STREAM_ERROR')) return { streamError: true }
  return { reasoning: 'The user wants a short reply.', content: `Mock reply to: ${prompt.slice(0, 80)}` }
}

function estimateTokens(body, reply) {
  const prompt = Math.ceil(JSON.stringify(body.messages ?? []).length / 4)
  const completion = Math.ceil(((reply.content ?? '') + (reply.reasoning ?? '') + (reply.toolCall?.arguments ?? '')).length / 4) + 1
  return { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion }
}

async function chat(req, res) {
  const body = await readBody(req)
  if (body === null) return error(res, 400, "The request body isn't valid JSON.")
  record(req, body)
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    return error(res, 400, 'Expected an OpenAI chat body with a non-empty `messages` array.', { code: 'invalid_messages', param: 'messages' })
  }
  const prompt = promptOf(body.messages)
  if (prompt.includes('MOCK_QUOTA') || state.sessionUsed >= SESSION_LIMIT) {
    const resetsAt = state.sessionResets
    const at = new Date(resetsAt)
    return error(res, 429, `You've reached your 5-hour limit (1,000,000 tokens, weighted by model). It resets at ${at.toUTCString().replace(' GMT', ' UTC')}, in 4 h 0 min.`, {
      type: 'insufficient_quota', code: 'quota_exceeded', window: 'session', reset_credits: state.resetCredits, resets_at: resetsAt,
      usage: { window: 'session', limit: SESSION_LIMIT, used: Math.max(state.sessionUsed, SESSION_LIMIT), resets_at: resetsAt, reset_credits: state.resetCredits },
    }, { ...usageHeaders(), 'Retry-After': String(Math.ceil((at.getTime() - Date.now()) / 1000)) })
  }
  if (prompt.includes('MOCK_KEY_QUOTA')) {
    return error(res, 429, 'This API key has used up its cap (200,000 tokens per day, weighted by model). It resets on Sat, 29 Nov 2026 00:00 UTC.', {
      type: 'insufficient_quota', code: 'key_quota_exceeded', window: 'day', reset_credits: state.resetCredits, resets_at: new Date(new Date().setUTCHours(24, 0, 0, 0)).toISOString(),
    }, { 'Retry-After': '3600' })
  }
  if (prompt.includes('MOCK_RATE') && state.rateHits++ < 1) {
    return error(res, 429, 'Too many requests: the limit is 120 a minute. Wait for X-RateLimit-Reset seconds.', { code: 'rate_limit_exceeded' }, { 'Retry-After': String(RETRY_AFTER) })
  }
  if (prompt.includes('MOCK_CAPACITY') && state.capacityHits++ < 2) {
    return error(res, 503, 'The GPU servers are starting up. Try again in a few minutes.', { type: 'server_error', code: 'capacity_starting', meta: { message_id: state.messageSeq++ } }, { 'Retry-After': String(RETRY_AFTER) })
  }
  if (prompt.includes('MOCK_BUSY') && state.busyHits++ < 2) {
    return error(res, 429, 'Too many replies are running for this key. Try again in a moment.', { code: 'too_many_running' }, { 'Retry-After': String(RETRY_AFTER) })
  }
  if (prompt.includes('MOCK_HOURLY')) {
    return error(res, 429, "This key's hourly token budget is used up.", { code: 'key_hourly_budget' }, { 'Retry-After': '1800' })
  }
  if (prompt.includes('MOCK_REGION')) {
    return error(res, 400, "This model isn't available on Secure Cloud yet. Use Latest (the default model) instead.", { code: 'model_unavailable_in_region', param: 'model' })
  }
  const model = body.model === undefined || body.model === 'latest' || body.model === 'calamari' ? MODELS[0] : MODELS.find(m => m.id === body.model)
  if (!model) return error(res, 400, `There's no model called "${body.model}". GET /api/v1/models lists the ones you can use.`, { code: 'model_not_found', param: 'model' })
  let images = 0
  for (const message of body.messages) {
    if (!Array.isArray(message.content)) continue
    for (const part of message.content) {
      if (part.type !== 'image_url') continue
      if (!model.supports_vision || message.role !== 'user') {
        return error(res, 400, 'This model or message role cannot accept images.', { code: 'unsupported_content' })
      }
      if (++images > 10 || !/^data:image\/(png|jpeg|gif|webp);base64,[\w+/]+=*$/u.test(part.image_url?.url)) {
        return error(res, 400, 'Invalid image input.', { code: 'invalid_messages' })
      }
    }
  }
  if (images > 0 && Buffer.byteLength(JSON.stringify(body)) > 4 * 1024 * 1024) {
    return error(res, 413, 'The JSON body exceeds 4 MiB.')
  }
  if (body.backend !== undefined && body.backend !== 'auto') {
    if (!state.staff) return error(res, 403, 'Only staff can choose the backend.', { code: 'backend_not_allowed', param: 'backend' })
    if (body.backend === 'gpu' && !model.backends.includes('gpu')) return error(res, 409, "This model isn't on our GPUs.", { code: 'backend_unavailable', param: 'backend' })
  }
  const servedBy = body.backend === 'tinker' ? 'tinker' : body.backend === 'gpu' ? 'gpu:dedicated' : state.servedBy
  if (body.max_tokens !== undefined && !(Number.isInteger(body.max_tokens) && body.max_tokens >= 1 && body.max_tokens <= 131072)) {
    return error(res, 400, '`max_tokens` must be a whole number from 1 to 131072.', { code: 'invalid_max_tokens', param: 'max_tokens' })
  }

  let sessionId = req.headers.session ?? req.headers['x-session-id']
  if (sessionId !== undefined) {
    const session = state.sessions.get(sessionId)
    if (!session) return error(res, 404, 'Unknown session.', { code: 'session_not_found' })
    if (session.locked) return error(res, 409, 'The model ended this conversation. Start a new one to keep going.', { code: 'conversation_ended' })
    if (session.ended) return error(res, 409, 'This session has ended. Start a new one, or leave out the Session header.', { code: 'session_ended' })
  } else {
    sessionId = `ses_${randomUUID().replace(/-/g, '').slice(0, 16)}`
    state.sessions.set(sessionId, { id: sessionId, title: prompt.slice(0, 80), model: model.id, metadata: null, calls: 0, created_at: new Date().toISOString(), ended: false, locked: false })
  }
  const session = state.sessions.get(sessionId)
  session.calls += 1
  session.updated_at = new Date().toISOString()
  const reply = chooseReply(body)
  const usage = estimateTokens(body, reply)
  const weighted = Math.ceil(usage.total_tokens * model.usage_weight)
  state.sessionUsed += weighted
  state.weeklyUsed += weighted
  state.keyUsed += weighted
  if (reply.ended) { session.locked = true; session.ended = true; session.ended_at = new Date().toISOString() }
  const messageId = state.messageSeq++
  const id = `chatcmpl-${messageId}`
  const created = Math.floor(Date.now() / 1000)
  const headers = { 'X-Message-Id': String(messageId), 'X-Session-Id': sessionId, ...usageHeaders(), ...(reply.ended ? { 'X-Conversation-Ended': 'true' } : {}), ...(state.staff ? { 'X-ZB-Served-By': servedBy } : {}) }
  const finish = reply.toolCall ? 'tool_calls' : 'stop'
  const effort = body.reasoning_effort
  const reasoning = effort === false ? undefined : reply.reasoning

  if (body.stream !== true) {
    const message = { role: 'assistant', content: reply.content ?? null, ...(reasoning ? { reasoning_content: reasoning } : {}), ...(reply.toolCall ? { tool_calls: [{ id: reply.toolCall.id, type: 'function', function: { name: reply.toolCall.name, arguments: reply.toolCall.arguments } }] } : {}) }
    return json(res, 200, { id, object: 'chat.completion', created, model: model.id, choices: [{ index: 0, message, finish_reason: finish }], usage, meta: { message_id: messageId, session_id: sessionId, model: model.id, ...(reply.ended ? { conversation_ended: true } : {}) } }, headers)
  }

  // A client that drops the connection before the body ends looks like a hang-up.
  res.on('close', () => { if (!res.writableFinished) state.hangups += 1 })
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-transform', 'x-request-id': randomUUID(), ...headers })
  const send = chunk => res.write(`data: ${JSON.stringify(chunk)}\n\n`)
  const base = { id, object: 'chat.completion.chunk', created, model: model.id }
  if (reasoning) send({ ...base, choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: reasoning } }] })
  if (reply.streamError) {
    send({ error: { message: "The model service had a problem and couldn't reply. Try again in a moment.", type: 'server_error', code: 'model_error' } })
    res.end()
    return
  }
  if (reply.toolCall) {
    const args = reply.toolCall.arguments
    const half = Math.ceil(args.length / 2)
    send({ ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: reply.toolCall.id, type: 'function', function: { name: reply.toolCall.name, arguments: args.slice(0, half) } }] } }] })
    send({ ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: args.slice(half) } }] }, finish_reason: 'tool_calls' }], usage })
  } else {
    const text = reply.content
    const cut = Math.ceil(text.length / 2)
    send({ ...base, choices: [{ index: 0, delta: { content: text.slice(0, cut) } }] })
    send({ ...base, choices: [{ index: 0, delta: { content: text.slice(cut) }, finish_reason: 'stop' }], usage, ...(reply.ended ? { meta: { conversation_ended: true } } : {}) })
  }
  res.write('data: [DONE]\n\n')
  if (prompt.includes('MOCK_LINGER')) await new Promise(resolve => setTimeout(resolve, 300))
  if (!res.destroyed) res.end()
}

async function startSession(req, res) {
  const body = await readBody(req)
  if (body === null) return error(res, 400, "The request body isn't valid JSON.")
  record(req, body)
  const model = body.model && body.model !== 'latest' ? MODELS.find(m => m.id === body.model) : MODELS[0]
  if (!model) return error(res, 400, `There's no model called "${body.model}".`)
  const id = `ses_${randomUUID().replace(/-/g, '').slice(0, 16)}`
  const createdAt = new Date().toISOString()
  state.sessions.set(id, { id, title: body.title ?? null, model: model.id, metadata: body.metadata ?? null, calls: 0, created_at: createdAt, updated_at: createdAt, ended: false, locked: false })
  return json(res, 200, { session_id: id, model: model.id, created_at: createdAt })
}

async function endSession(req, res) {
  const body = await readBody(req)
  if (body === null) return error(res, 400, "The request body isn't valid JSON.")
  record(req, body)
  const unknown = Object.keys(body).filter(k => k !== 'session_id' && k !== 'feedback')
  if (unknown.length > 0) return error(res, 400, `Invalid body (unknown field ${unknown.map(k => `\`${k}\``).join(', ')}).`, { code: 'invalid_body' })
  const id = req.headers.session ?? body.session_id
  if (!id) return error(res, 400, 'Send the session to end.', { code: 'session_required' })
  const session = state.sessions.get(id)
  if (!session) return error(res, 404, 'Unknown session.', { code: 'session_not_found' })
  if (session.ended) return error(res, 409, 'This session has already ended.', { code: 'session_ended' })
  session.ended = true
  session.ended_at = new Date().toISOString()
  session.feedback = body.feedback ?? []
  return json(res, 200, { session_id: id, ended_at: session.ended_at, replies: session.calls, feedback_saved: session.feedback.length })
}


// ---- sign-in (zb login) -------------------------------------------------------------------------
const token64 = (n = 24) => randomBytes(n).toString('base64url')
const sha = text => createHash('sha256').update(text).digest('base64url')
const USER_CODE_LETTERS = 'BCDFGHJKLMNPQRSTVWXZ'

async function authStart(req, res, origin) {
  const body = await readBody(req)
  record(req, body)
  const ok = body && typeof body === 'object'
    && (body.redirect_port === undefined || (Number.isInteger(body.redirect_port) && body.redirect_port >= 1024 && body.redirect_port <= 65535))
    && (body.code_challenge === undefined || /^[A-Za-z0-9_-]{43}$/u.test(body.code_challenge))
    && (body.state === undefined || /^[\x21-\x7e]{1,200}$/u.test(body.state))
  if (!ok) return error(res, 400, 'Invalid sign-in request. redirect_port is 1024 to 65535, code_challenge is a 43-character base64url S256 value.')
  if (body.redirect_port && !body.code_challenge) return error(res, 400, 'A browser sign-in needs a code_challenge (PKCE, S256).', { param: 'code_challenge' })
  const clientName = String(body.client_name ?? '').trim().slice(0, 60) || 'a computer'
  const expiresAt = Date.now() + LOGIN_TTL * 1000
  if (body.redirect_port) {
    const pageToken = token64()
    state.logins.push({ kind: 'browser', clientName, pageToken, port: body.redirect_port, challenge: body.code_challenge, state: body.state ?? null, status: 'pending', expiresAt })
    return json(res, 200, { method: 'browser', authorize_url: `${origin}/connect/${pageToken}`, expires_in: LOGIN_TTL })
  }
  const deviceCode = token64(32)
  const userCode = Array.from({ length: 8 }, () => USER_CODE_LETTERS[randomBytes(1)[0] % USER_CODE_LETTERS.length]).join('')
  state.logins.push({ kind: 'device', clientName, deviceCode, userCode, status: 'pending', expiresAt, lastPolledAt: 0 })
  return json(res, 200, { method: 'device', device_code: deviceCode, user_code: `${userCode.slice(0, 4)}-${userCode.slice(4)}`, verification_uri: `${origin}/connect`, expires_in: LOGIN_TTL, interval: LOGIN_INTERVAL })
}

function decide(login, approve) {
  if (login.status !== 'pending') return false
  login.status = approve ? 'approved' : 'denied'
  if (approve && login.kind === 'browser') login.authCode = token64(32)
  return true
}

async function authToken(req, res) {
  const body = await readBody(req)
  record(req, { ...body, code: body?.code ? '<code>' : undefined, code_verifier: body?.code_verifier ? '<verifier>' : undefined, device_code: body?.device_code ? '<device>' : undefined })
  const fail = (code, message, status = 400) => error(res, status, message, { code })
  let login
  if (body?.grant_type === 'authorization_code' && typeof body.code === 'string' && /^[A-Za-z0-9._~-]{43,128}$/u.test(body.code_verifier ?? '')) {
    login = state.logins.find(l => l.kind === 'browser' && l.authCode !== undefined && l.authCode === body.code)
  } else if (body?.grant_type === 'device_code' && typeof body.device_code === 'string') {
    login = state.logins.find(l => l.kind === 'device' && l.deviceCode === body.device_code)
  } else {
    return error(res, 400, 'Send { "grant_type": "authorization_code", "code", "code_verifier" } or { "grant_type": "device_code", "device_code" }.')
  }
  if (!login) return fail('invalid_grant', "That sign-in code isn't valid. Run zb login again.")
  if (login.expiresAt <= Date.now()) return fail('expired_token', 'The sign-in request expired before it was approved. Run zb login again.')
  if (login.kind === 'device') {
    const tooSoon = login.lastPolledAt && Date.now() - login.lastPolledAt < (LOGIN_INTERVAL - 1) * 1000
    login.lastPolledAt = Date.now()
    login.polls = (login.polls ?? 0) + 1
    if (tooSoon) return fail('slow_down', `Check at most every ${LOGIN_INTERVAL} seconds.`)
    if (login.status === 'pending') return fail('authorization_pending', 'Waiting for you to approve the sign-in in your browser.')
  } else if (sha(body.code_verifier) !== login.challenge) {
    return fail('invalid_grant', "That sign-in code isn't valid. Run zb login again.")
  }
  if (login.status === 'denied') return fail('access_denied', 'The sign-in was cancelled in the browser.')
  if (login.status !== 'approved') return fail('invalid_grant', 'This sign-in has already been used. Run zb login again.')
  login.status = 'used'
  login.authCode = undefined
  if (state.tooManyKeys) return fail('too_many_keys', 'You have 10 active API keys. Revoke one on the API keys page, then run zb login again.', 409)
  return json(res, 200, issueKey(login.clientName))
}

function connectPage(res, path, url) {
  if (path === '/connect/done') {
    res.writeHead(200, { 'content-type': 'text/html' })
    return res.end(`<!doctype html><title>Zerobounds</title><p>${url.searchParams.get('result') === 'cancelled' ? 'Sign-in cancelled.' : 'Signed in. You can close this tab.'}</p>`)
  }
  const login = state.logins.find(l => l.kind === 'browser' && `/connect/${l.pageToken}` === path)
  if (!login) return error(res, 404, 'Unknown sign-in request.')
  const decision = url.searchParams.get('decision')
  if (decision !== 'approve' && decision !== 'deny') {
    res.writeHead(200, { 'content-type': 'text/html' })
    return res.end(`<!doctype html><title>Zerobounds</title><p>Sign in ${login.clientName}? <a href="?decision=approve">Approve</a> <a href="?decision=deny">Deny</a></p>`)
  }
  if (!decide(login, decision === 'approve')) return error(res, 409, 'This sign-in request has already been answered.')
  const back = new URL(`http://127.0.0.1:${login.port}/callback`)
  if (login.authCode) back.searchParams.set('code', login.authCode)
  else back.searchParams.set('error', 'access_denied')
  if (login.state) back.searchParams.set('state', login.state)
  res.writeHead(302, { location: back.toString() })
  return res.end()
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? '/', `http://${req.headers.host}`)
    const path = url.pathname
    if (path === '/__mock/requests') return json(res, 200, { requests: state.requests, hangups: state.hangups })
    if (path === '/__mock/reset' && req.method === 'POST') { state = freshState(); return json(res, 200, { ok: true }) }
    if (path === '/__mock/state' && req.method === 'POST') {
      const body = await readBody(req)
      for (const key of ['sessionUsed', 'weeklyUsed', 'keyUsed', 'resetCredits']) if (typeof body?.[key] === 'number') state[key] = body[key]
      // Banked resets follow the count, so POST /usage/reset can spend what /usage reports.
      if (typeof body?.resetCredits === 'number') {
        const used = state.resets.filter(r => r.used_at)
        const fresh = Array.from({ length: body.resetCredits }, (_, i) => ({ id: 100 + used.length + i, granted_at: new Date(Date.now() - 3_600_000).toISOString(), used_at: null }))
        state.resets = [...used, ...fresh]
      }
      if (typeof body?.tooManyKeys === 'boolean') state.tooManyKeys = body.tooManyKeys
      if (typeof body?.staff === 'boolean') state.staff = body.staff
      if (typeof body?.servedBy === 'string') state.servedBy = body.servedBy
      if (body?.meName === null || typeof body?.meName === 'string') state.meName = body.meName
      if (typeof body?.meEmail === 'string') state.meEmail = body.meEmail
      if (Array.isArray(body?.announcements)) state.announcements = body.announcements
      return json(res, 200, { ok: true })
    }
    if (path === '/__mock/issue-key' && req.method === 'POST') {
      const body = await readBody(req)
      return json(res, 200, issueKey(String(body?.client_name ?? 'mock').slice(0, 60)))
    }
    if (path === '/__mock/device' && req.method === 'POST') {
      const body = await readBody(req)
      const code = String(body?.user_code ?? '').toUpperCase().replace(/[^A-Z]/gu, '')
      const login = state.logins.find(l => l.kind === 'device' && l.userCode === code)
      if (!login) return error(res, 404, "That code didn't match a sign-in request.")
      if (body?.decision === 'expire') { login.expiresAt = 0; return json(res, 200, { ok: true }) }
      return json(res, decide(login, body?.decision !== 'deny') ? 200 : 409, { ok: true })
    }
    if (path === '/__mock/revoked') return json(res, 200, state.revoked)
    if (path === '/__mock/logins') return json(res, 200, { logins: state.logins.map(({ kind, clientName, port, status, polls }) => ({ kind, clientName, port, status, polls })) })
    if (path === '/connect/done' || path.startsWith('/connect/')) return connectPage(res, path, url)
    if (path === '/api/v1/auth/start' && req.method === 'POST') return authStart(req, res, `http://${req.headers.host}`)
    if (path === '/api/v1/auth/token' && req.method === 'POST') return authToken(req, res)
    if (!path.startsWith('/api/v1/')) return error(res, 404, 'Not found.', { code: 'not_found' })
    if (path === '/api/v1/announcements' && req.method === 'GET') {
      // Public, like the site: no key needed, cacheable for 30 s.
      record(req, null)
      state.requests.at(-1).hadKey = Boolean(req.headers.authorization || req.headers['api-key'] || req.headers['x-api-key'])
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'public, max-age=30' })
      return res.end(JSON.stringify({ object: 'list', data: state.announcements }))
    }
    if (!authorized(req)) {
      return error(res, 401, 'Missing or invalid API key. Send it as `API-Key: zbt_...` or `Authorization: Bearer zbt_...`, or sign in.', { code: 'invalid_api_key' })
    }
    const route = `${req.method} ${path.slice('/api/v1'.length)}`
    switch (route) {
      case 'GET /me': record(req, null); return me(req, res)
      case 'DELETE /auth/key': {
        record(req, null)
        const key = requestKey(req)
        if (!issuedKeys.has(key)) {
          return error(res, 403, 'This key was pasted, so it can only be revoked on the API keys page.', { code: 'sign_in_required' })
        }
        issuedKeys.delete(key)
        state.revoked.byRequest += 1
        return json(res, 200, { object: 'api_key', revoked: true })
      }
      case 'GET /models': return json(res, 200, { object: 'list', data: state.staff ? MODELS : MODELS.map(({ backends: _staffOnly, ...model }) => model) })
      case 'GET /usage': return json(res, 200, usageBody())
      case 'GET /usage/resets': return json(res, 200, { object: 'list', data: state.resets.filter(r => !r.used_at).map(r => ({ ...r, object: 'usage.reset_credit' })), used: state.resets.filter(r => r.used_at).map(r => ({ ...r, object: 'usage.reset_credit' })) })
      case 'POST /usage/reset': {
        const body = await readBody(req)
        record(req, body)
        const credit = state.resets.find(r => !r.used_at && (body?.reset_id === undefined || r.id === body.reset_id))
        if (!credit) return error(res, 409, "You don't have any banked resets.", { code: 'no_reset_credits' })
        credit.used_at = new Date().toISOString()
        state.resetCredits = Math.max(0, state.resetCredits - 1)
        state.sessionUsed = 0
        state.weeklyUsed = 0
        return json(res, 200, { object: 'usage.reset', reset_id: credit.id, reset_credits: state.resetCredits, session: { used: 0, remaining: SESSION_LIMIT }, weekly: { used: 0, remaining: WEEKLY_LIMIT } })
      }
      case 'POST /start-session': return startSession(req, res)
      case 'POST /end-session': return endSession(req, res)
      case 'GET /sessions': {
        const data = [...state.sessions.values()].reverse().slice(0, Number(url.searchParams.get('limit') ?? 20)).map(s => ({ id: s.id, object: 'session', title: s.title, model: s.model, metadata: s.metadata, calls: s.calls, created_at: s.created_at, updated_at: s.updated_at ?? s.created_at, ended_at: s.ended_at ?? null }))
        return json(res, 200, { object: 'list', data, has_more: false })
      }
      case 'POST /chat/completions':
      case 'POST /chat':
        return chat(req, res)
      default:
        if (path.startsWith('/api/v1/models/')) {
          const id = decodeURIComponent(path.slice('/api/v1/models/'.length))
          const model = id === 'latest' ? MODELS[0] : MODELS.find(m => m.id === id)
          return model ? json(res, 200, model) : error(res, 404, `There's no model called "${id}".`, { code: 'model_not_found', param: 'id' })
        }
        return error(res, 404, 'Not found.', { code: 'not_found' })
    }
  } catch (cause) {
    console.error('[zerobounds-mock]', cause)
    if (!res.headersSent) error(res, 500, 'Mock failure.', { code: 'internal_error' })
    else res.end()
  }
})

server.listen(PORT, '127.0.0.1', () => {
  console.log(`zerobounds-mock listening on http://127.0.0.1:${server.address().port}/api/v1`)
})
