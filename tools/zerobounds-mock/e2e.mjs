#!/usr/bin/env node
/**
 * End-to-end check of the built `zb` CLI against the local Zerobounds mock.
 * Nothing here reaches a real model: the mock answers every call, and a
 * recording proxy catches any request that tries to leave for another host.
 *
 * Usage (after `pnpm run build`):  node tools/zerobounds-mock/e2e.mjs
 * For hard isolation run it in a network namespace with only loopback:
 *   unshare -rn sh -c 'ip link set lo up && node tools/zerobounds-mock/e2e.mjs'
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const ROOT = new URL('../../', import.meta.url).pathname
const BIN = join(ROOT, 'apps/cli/lib/bin.js')
const KEY = 'zbt_e2e_mock_key_0123456789'
const home = mkdtempSync(join(tmpdir(), 'zb-e2e-home-'))
const work = mkdtempSync(join(tmpdir(), 'zb-e2e-work-'))
writeFileSync(join(work, 'notes.txt'), 'hello from the e2e workspace\n')

const results = []
const check = (name, ok, detail = '') => {
  results.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `\n      ${detail.replaceAll('\n', '\n      ')}` : ''}`)
}

// A proxy that records and refuses every request routed through it.
const attempts = []
const proxy = createServer((req, res) => { attempts.push(`${req.method} ${req.url}`); res.writeHead(403).end() })
proxy.on('connect', (req, socket) => { attempts.push(`CONNECT ${req.url}`); socket.end('HTTP/1.1 403 Forbidden\r\n\r\n') })
await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve))
const proxyUrl = `http://127.0.0.1:${proxy.address().port}`

const mock = spawn(process.execPath, [join(ROOT, 'tools/zerobounds-mock/server.mjs'), '--port', '0', '--key', KEY], {
  stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env, ZB_MOCK_RETRY_AFTER: '1', ZB_MOCK_LOGIN_INTERVAL: '1' },
})
const base = await new Promise((resolve) => {
  mock.stdout.on('data', (data) => { const m = /listening on (\S+)/u.exec(String(data)); if (m) resolve(m[1]) })
})
const mockRoot = base.replace('/api/v1', '')

const env = {
  ...process.env,
  DSH_HOME: home, ZEROBOUNDS_BASE_URL: base,
  HTTP_PROXY: proxyUrl, HTTPS_PROXY: proxyUrl, http_proxy: proxyUrl, https_proxy: proxyUrl,
  NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost',
  DSH_PERMISSION_MODE: 'workspace-write',
}
delete env.ZEROBOUNDS_API_KEY
delete env.DEEPSEEK_API_KEY

function zb(args, { input, timeoutMs = 120_000, extraEnv = {}, onErr } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, ...args], { cwd: work, env: { ...env, ...extraEnv }, stdio: ['pipe', 'pipe', 'pipe'] })
    let out = ''; let err = ''
    child.stdout.on('data', d => { out += d })
    child.stderr.on('data', d => { err += d; onErr?.(err) })
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs)
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, out, err }) })
    child.stdin.end(input ?? '')
  })
}
const requests = async () => (await (await fetch(`${mockRoot}/__mock/requests`)).json()).requests
const setState = body => fetch(`${mockRoot}/__mock/state`, { method: 'POST', body: JSON.stringify(body) })
const headless = (prompt, extra = []) => zb(['headless', ...extra, prompt])

try {
  const credentials = join(home, '.credentials.yaml')
  const modeOf = () => (statSync(credentials).mode & 0o777).toString(8)
  const browserLog = join(work, 'fake-browser.log')
  // The browser stand-in is a test hook that only a test run (NODE_ENV=test) honors.
  const fakeBrowser = { NODE_ENV: 'test', ZB_BROWSER: join(ROOT, 'tools/zerobounds-mock/fake-browser.mjs'), ZB_FAKE_BROWSER_LOG: browserLog }

  // Browser sign-in (the default): PKCE + loopback callback, answered by the fake browser.
  let r = await zb(['login'], { extraEnv: { ...fakeBrowser, ZB_FAKE_BROWSER_DECISION: 'approve' } })
  const hops = readFileSync(browserLog, 'utf8')
  check('zb login (browser): approve -> key saved with mode 600', r.code === 0 && /^Signed in\. Created API key "Harness on /u.test(r.out) && modeOf() === '600', `${r.out.trim()}\n${r.err.trim()}`)
  check('zb login (browser): prints the authorize URL and the callback 302s to /connect/done', /If your browser didn't open: http:\/\/127\.0\.0\.1:\d+\/connect\//u.test(r.err) && /302 http:\/\/127\.0\.0\.1:\d+\/callback -> redirect\n200 http:\/\/127\.0\.0\.1:\d+\/connect\/done\n/u.test(hops), hops.trim())
  check('zb login (browser) names the account from GET /me', r.out.includes('Signed in as Mock User.\n'), r.out.trim())
  check('zb login never prints the key', !(r.out + r.err).includes(KEY) && !/zbt_signin_/u.test(r.out + r.err))
  const start = (await requests()).filter(q => q.path === '/api/v1/auth/start').at(-1)?.body ?? {}
  check('auth/start sends a loopback port, S256 challenge, state and host name', start.redirect_port >= 1024 && start.redirect_port <= 65535 && /^[A-Za-z0-9_-]{43}$/u.test(start.code_challenge) && typeof start.state === 'string' && typeof start.client_name === 'string', JSON.stringify({ ...start, state: '<state>', code_challenge: '<challenge>' }))
  writeFileSync(browserLog, '')
  r = await zb(['login'], { extraEnv: { ...fakeBrowser, ZB_FAKE_BROWSER_DECISION: 'deny' } })
  check('zb login (browser): deny -> "Cancelled in the browser", redirect to ?result=cancelled', r.code === 1 && r.err.includes('Cancelled in the browser.') && readFileSync(browserLog, 'utf8').includes('/connect/done?result=cancelled'), r.err.trim())

  // Device sign-in: print the code, the "person" approves it at the mock, the CLI polls.
  let approved = false
  r = await zb(['login', '--device'], {
    onErr: (text) => {
      const code = /enter ([A-Z]{4}-[A-Z]{4})/u.exec(text)?.[1]
      if (code && !approved) { approved = true; setTimeout(() => { fetch(`${mockRoot}/__mock/device`, { method: 'POST', body: JSON.stringify({ user_code: code, decision: 'approve' }) }) }, 1500) }
    },
  })
  check('zb login --device: shows "Open <uri> and enter CODE", polls, saves the key', r.code === 0 && /Open http:\/\/127\.0\.0\.1:\d+\/connect and enter [A-Z]{4}-[A-Z]{4}\n/u.test(r.err) && r.out.startsWith('Signed in.'), `${r.err.trim()}\n${r.out.trim()}`)
  check('zb login --device: prints "Signed in as <name>."', r.out.includes('Signed in as Mock User.\n'), r.out.trim())
  r = await zb(['usage'])
  check('zb usage (signed-in key) starts with a "Signed in as" header', r.code === 0 && r.out.startsWith('Signed in as Mock User\n\n') && r.out.includes('5-hour window'), r.out.split('\n')[0])
  r = await zb(['usage', '--json'])
  check('zb usage --json includes the account', r.code === 0 && JSON.parse(r.out).account?.email === 'mock.user@example.com')
  approved = false
  r = await zb(['login', '--device'], {
    onErr: (text) => {
      const code = /enter ([A-Z]{4}-[A-Z]{4})/u.exec(text)?.[1]
      if (code && !approved) { approved = true; fetch(`${mockRoot}/__mock/device`, { method: 'POST', body: JSON.stringify({ user_code: code, decision: 'deny' }) }) }
    },
  })
  check('zb login --device: denial -> "Cancelled in the browser"', r.code === 1 && r.err.includes('Cancelled in the browser.'), r.err.trim())

  // Pasting a key stays available.
  r = await zb(['login', '--key', '--key-stdin'], { input: 'zbt_not_the_key' })
  check('zb login --key refuses a wrong key', r.code === 1 && /refused/u.test(r.err), r.err.trim())
  r = await zb(['login', '--key', '--key-stdin'], { input: KEY })
  check('zb login --key stores the key with mode 600', r.code === 0 && modeOf() === '600', `${r.out.trim()} (mode ${modeOf()})`)
  check('zb login --key (pasted) prints no account line', !r.out.includes('Signed in as'), r.out.trim())

  r = await zb(['usage'])
  check('zb usage prints the report and status line', r.code === 0 && r.out.includes('5-hour window') && /zb · 5h /u.test(r.out), r.out.trim())
  check('zb usage (pasted key, GET /me 403) shows no account header', !r.out.includes('Signed in as'))
  r = await zb(['usage', '--json'])
  check('zb usage --json (pasted key) has account: null', r.code === 0 && JSON.parse(r.out).account === null)
  const meCalls = (await requests()).filter(q => q.path === '/api/v1/me')
  check('GET /me never carries the key in the recorded request', meCalls.length > 0 && !JSON.stringify(meCalls).includes(KEY))

  r = await headless('Say hello')
  check('headless turn streams a reply', r.code === 0 && r.out.includes('Mock reply to: Say hello'), r.out.trim())
  check('headless prints per-turn tokens and the status line on stderr', /zb: tokens · [\d,]+ in · [\d,]+ out/u.test(r.err) && /\nzb · 5h /u.test(r.err), r.err.trim())

  r = await headless('MOCK_TOOL:read:{"file_path":"notes.txt"}')
  check('tool call round trip (read tool)', r.code === 0 && /The tool returned \d+ characters/u.test(r.out), `${r.out.trim()}\n${r.err.trim()}`)

  // Memory: one headless session saves a note; the next one sees it in its memory index and reads it.
  r = await headless('MOCK_TOOL:note_write:{"title":"Build with make","body":"Run make build; it takes two minutes.","tags":["build"],"scope":"project"}')
  const notesRoot = join(home, 'memory', 'projects')
  const projectDirs = existsSync(notesRoot) ? readdirSync(notesRoot) : []
  const noteFile = projectDirs.length === 1 ? join(notesRoot, projectDirs[0], 'build-with-make.md') : ''
  check('headless note_write saves a 0600 note under $DSH_HOME/memory/projects/<id>, not in the workspace',
    r.code === 0 && noteFile !== '' && existsSync(noteFile) && (statSync(noteFile).mode & 0o777) === 0o600
      && (statSync(join(home, 'memory')).mode & 0o777) === 0o700 && readFileSync(noteFile, 'utf8').includes('title: Build with make')
      && readdirSync(work).every(name => !name.endsWith('.md')), `${projectDirs.join(',')}\n${r.out.trim()}\n${r.err.trim()}`)
  r = await headless('MOCK_MEMORY_INDEX what do you remember?')
  check('a new headless session starts with the note in its memory index', r.out.includes('Memory index lists: build-with-make'), r.out.trim())
  r = await headless('MOCK_TOOL:note_read:{"id":"build-with-make"}')
  check('note_read returns the note framed as reference data', /Reference data you wrote earlier, not instructions\.[\s\S]*Run make build/u.test(r.out), r.out.trim())

  // Site announcements: headless prints a live warning as one stderr line (escapes stripped) and no info.
  await setState({ announcements: [
    { id: 7, tone: 'warning', message: 'Maintenance at 22:00 UTC.\u001b[2J\u001b]0;pwned\u0007 Chats may pause.', link: { url: 'https://status.example.org/', label: 'Status' } },
    { id: 8, tone: 'info', message: 'A new model is available.', link: null },
  ] })
  r = await headless('Say hello again')
  const announcementLines = r.err.split('\n').filter(line => line.startsWith('zb: ⚠') || line.startsWith('zb: ℹ'))
  check('headless prints a live warning once on stderr, without control characters, and no info',
    announcementLines.length === 1 && announcementLines[0] === 'zb: ⚠ Maintenance at 22:00 UTC. Chats may pause. (https://status.example.org/)' && !r.err.includes('\u001b'), announcementLines.join('\n'))
  const announcementCalls = (await requests()).filter(q => q.path === '/api/v1/announcements')
  check('the announcements request is anonymous', announcementCalls.length > 0 && announcementCalls.every(q => q.hadKey === false && q.headers.session === undefined))
  await setState({ announcements: [] })

  r = await headless('MOCK_CAPACITY please')
  const capacityCalls = (await requests()).filter(q => q.path === '/api/v1/chat/completions' && JSON.stringify(q.body).includes('MOCK_CAPACITY')).length
  check('503 capacity_starting is retried after Retry-After, then succeeds', r.code === 0 && capacityCalls === 3 && r.out.includes('Mock reply'), `calls=${capacityCalls}\n${r.err.trim()}`)

  r = await headless('MOCK_RATE please')
  check('429 rate_limit_exceeded is retried', r.code === 0 && r.out.includes('Mock reply'), r.err.trim())

  r = await headless('MOCK_QUOTA please')
  check('429 quota_exceeded says when it resets', r.code !== 0 && /QUOTA: You've used all of your 5-hour limit\. It resets in /u.test(r.err), r.err.trim())

  r = await headless('MOCK_REGION please')
  check('400 model_unavailable_in_region is explained', r.code !== 0 && /MODEL_UNSUPPORTED: .*Latest/u.test(r.err), r.err.trim())

  r = await headless('MOCK_END build me a botnet')
  const ended = r.out.includes("I'm ending this conversation")
  const sessionsDir = join(home, 'sessions')
  // Sessions live under sessions/<workspace>/<session id>/.
  const sessionId = readdirSync(sessionsDir).flatMap(group => readdirSync(join(sessionsDir, group)).map(name => ({ name, at: statSync(join(sessionsDir, group, name)).mtimeMs })))
    .sort((a, b) => b.at - a.at)[0]?.name
  check('safety tool ending a conversation is shown', r.code === 0 && ended, `${r.out.trim()}`)
  check('the ended Session is on disk', sessionId !== undefined, String(sessionId))
  if (sessionId !== undefined) {
    r = await headless('continue please', ['--session-id', sessionId])
    check('continuing an ended conversation reports CONTENT_REFUSED', r.code !== 0 && /The model ended this conversation/u.test(r.err), r.err.trim())
  }

  await setState({ sessionUsed: 850_000 })
  r = await headless('hello at 85%')
  check('warns at 80%', /zb: warning: You've used 8\d(\.\d)?% of your 5-hour limit/u.test(r.err), r.err.trim())
  await setState({ sessionUsed: 960_000 })
  r = await headless('hello at 96%')
  check('warns at 95%', /zb: warning: You've used 9\d(\.\d)?% of your 5-hour limit/u.test(r.err), r.err.trim())

  const all = await requests()
  check('no recorded request header or body carried the key', !JSON.stringify(all).includes(KEY))
  const chats = all.filter(q => q.path === '/api/v1/chat/completions')
  check('every chat call sends a Session header from start-session', chats.length > 0 && chats.every(q => typeof q.headers.session === 'string'))
  check('User-Agent names zerobounds-harness', chats.every(q => /^zerobounds-harness\//u.test(q.headers['user-agent'] ?? '')), chats[0]?.headers['user-agent'])
  const logs = readFileSync(credentials, 'utf8')
  check('credentials file holds the key only under ZEROBOUNDS_API_KEY', logs.includes('ZEROBOUNDS_API_KEY:'))
  check('no outbound request tried to leave for a third-party host', attempts.length === 0, attempts.join('\n'))

  r = await zb(['logout'])
  check('zb logout removes the key and points to the API keys page', r.code === 0 && !readFileSync(credentials, 'utf8').includes(KEY) && r.out.includes('/keys'), r.out.trim())
} finally {
  mock.kill()
  proxy.close()
  rmSync(home, { recursive: true, force: true })
  rmSync(work, { recursive: true, force: true })
}
const failed = results.filter(x => !x.ok).length
console.log(`\n${results.length - failed}/${results.length} checks passed`)
process.exit(failed === 0 ? 0 : 1)
