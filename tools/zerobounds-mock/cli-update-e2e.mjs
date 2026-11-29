#!/usr/bin/env node
/**
 * CLI update end to end, against a local update service and fake GitHub over TLS (test-only CA):
 * install.sh (served by the update service) installs the old CLI bundle and the desktop AppImage
 * into a clean HOME; `zb update` refuses a forged feed and a tampered download, then moves to the new
 * version; the "update available" notice appears at most once a day and ZB_NO_UPDATE_CHECK turns it
 * off; an older, validly signed feed replayed by the server afterwards is refused. Loopback only:
 *
 *   unshare -rn sh -c 'ip link set lo up && exec node tools/zerobounds-mock/cli-update-e2e.mjs --old <release dir> --new <release dir> \
 *     --keys <dir> --tls <dir> --updater ~/Documents/Updater --work /tmp/upd-e2e/cli'
 *
 * --keys holds throwaway release-signing.key/.pub and timestamp.key/.pub (`updater keygen --out DIR` and
 * `updater keygen --out DIR --name timestamp`). The release dirs come from `scripts/release/release.mjs build`
 * and `sign` with ZB_DESKTOP_UPDATE_URL=https://127.0.0.1:8443/, ZB_UPDATE_PUBLIC_KEYS and ZB_UPDATE_TIMESTAMP_KEYS
 * set to those public keys, built before either is published (the build floor refuses older feeds); the second
 * may be `build --skip-build --no-desktop --floor-serial 0` from the same packaging tree.
 */
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'

const { values } = parseArgs({ options: { old: { type: 'string' }, new: { type: 'string' }, keys: { type: 'string' }, tls: { type: 'string' },
  updater: { type: 'string' }, work: { type: 'string' } } })
for (const name of ['old', 'new', 'keys', 'tls', 'updater', 'work']) if (!values[name]) throw new Error(`--${name} is required`)
const work = resolve(values.work)
rmSync(work, { recursive: true, force: true })
mkdirSync(work, { recursive: true })
const results = []
const check = (name, ok, detail = '') => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`) }
const manifest = dir => JSON.parse(readFileSync(join(dir, 'release-manifest.json'), 'utf8'))
const oldRelease = manifest(values.old)
const newRelease = manifest(values.new)
const cliOf = release => release.artifacts.find(a => a.id === 'cli-linux-x64')
const publicKey = readFileSync(join(values.keys, 'release-signing.pub'), 'utf8').trim()
const timestampKey = readFileSync(join(values.keys, 'timestamp.pub'), 'utf8').trim()
const tls = file => join(values.tls, file)
const releasesDir = join(work, 'stack', 'releases')
for (const [release, dir] of [[oldRelease, values.old], [newRelease, values.new]]) {
  mkdirSync(join(releasesDir, release.tag), { recursive: true })
  for (const name of [...release.artifacts.map(a => a.name), 'SHA256SUMS', 'release-manifest.signed']) symlinkSync(join(resolve(dir), name), join(releasesDir, release.tag, name))
}

let stack
const stackEnv = { ...process.env, SSL_CERT_FILE: tls('ca.pem') }
async function startStack() {
  stack = spawn(join(values.updater, '.venv/bin/python'), [join(values.updater, 'tests/e2e_stack.py'), '--work', join(work, 'stack'), '--private',
    '--public-keys', publicKey, '--timestamp-key', join(values.keys, 'timestamp.key'), '--tls-cert', tls('server.pem'), '--tls-key', tls('server.key'),
    '--port', '8443', '--github-port', '8444'],
  { env: stackEnv, stdio: ['ignore', 'pipe', 'inherit'] })
  await new Promise((done, fail) => {
    stack.stdout.on('data', chunk => { if (String(chunk).includes('READY')) done() })
    stack.once('exit', code => { fail(new Error(`update stack exited ${code}`)) })
  })
}
async function stopStack() { stack.kill(); await new Promise(done => { stack.once('exit', done) }) }
// The admin API is only on the stack's unix socket (HMAC-authenticated); the ledger lives in the work directory.
const updater = (...args) => execFileSync(join(values.updater, '.venv/bin/updater'), args, { encoding: 'utf8', env: {
  ...stackEnv, UPDATER_ADMIN_SOCKET: join(work, 'stack/admin.sock'), UPDATER_ADMIN_TOKEN: readFileSync(join(work, 'stack/admin-token'), 'utf8'),
  UPDATER_SIGNING_KEY: join(values.keys, 'release-signing.key'), UPDATER_PUBLIC_KEYS: publicKey, UPDATER_TIMESTAMP_PUBLIC_KEYS: timestampKey,
  UPDATER_LEDGER: join(work, 'ledger.json') } })

const home = join(work, 'home')
mkdirSync(home, { recursive: true })
// The test-only CA reaches curl (install.sh) and Node (zb) only through these variables, only here.
const env = { HOME: home, PATH: `${home}/.local/bin:/usr/bin:/bin`, SHELL: '/bin/sh', TMPDIR: work, LANG: 'C.UTF-8',
  CURL_CA_BUNDLE: tls('ca.pem'), NODE_EXTRA_CA_CERTS: tls('ca.pem'), TERM: 'xterm' }
const zb = (args, extra = {}) => spawnSync(join(home, '.local/bin/zb'), args, { env: { ...env, ...extra }, encoding: 'utf8', timeout: 300_000 })
/** Run zb on a pseudo-terminal (the notice only appears on a terminal). */
const zbTty = (args, extra = {}) => spawnSync('python3', ['-c', 'import pty, sys; pty.spawn(sys.argv[1:])', join(home, '.local/bin/zb'), ...args],
  { env: { ...env, ...extra }, encoding: 'utf8', timeout: 300_000 })
const current = () => readlinkSync(join(home, '.local/share/vantage/cli/current'))
const checkFile = join(home, '.zerobounds/update/check.json')
const readCheck = () => (existsSync(checkFile) ? JSON.parse(readFileSync(checkFile, 'utf8')) : {})

const v1 = oldRelease.version
const v2 = newRelease.version
const curl = path => execFileSync('curl', ['-sf', '--cacert', tls('ca.pem'), `https://127.0.0.1:8443${path}`])
try {
  await startStack()
  updater('bootstrap', '--yes')
  updater('publish', v1, '--channel', 'stable', '--manifest', join(values.old, 'release-manifest.signed'), '--yes')
  const firstFeed = curl('/v1/channels/stable/feed')

  // install.sh from the update service, into a clean HOME, CLI and desktop app.
  const install = spawnSync('sh', ['-c', 'curl -fsSL https://127.0.0.1:8443/install.sh | sh -s -- --desktop'], { env, encoding: 'utf8', timeout: 600_000 })
  check('install.sh installs the CLI and the desktop app from the private (fake) GitHub release', install.status === 0 && current() === v1,
    (install.stderr ?? '').trim().split('\n').slice(-3).join(' / '))
  const appImage = join(home, '.local/share/vantage/desktop/vantage.AppImage')
  const appSha = existsSync(appImage) ? createHash('sha256').update(readFileSync(appImage)).digest('hex') : ''
  check('install.sh: the AppImage matches the signed SHA-256 and has a .desktop entry and icon',
    appSha === oldRelease.artifacts.find(a => a.id === 'desktop-linux-x64').sha256 && existsSync(join(home, '.local/share/applications/vantage.desktop'))
    && existsSync(join(home, '.local/share/icons/hicolor/512x512/apps/vantage.png')))
  rmSync(appImage, { force: true })
  const version = zb(['--version'])
  check('the installed bundle runs', version.status === 0, (version.stdout ?? '').trim() || (version.stderr ?? String(version.error)).trim().slice(0, 200))
  const upToDate = zb(['update', '--check'])
  check('zb update --check: up to date while only the installed version is published', upToDate.status === 0 && /is up to date \(stable\)/u.test(upToDate.stdout), upToDate.stdout.trim())

  // Forged feed: the server serves a feed for v2 signed by another key.
  updater('publish', v2, '--channel', 'stable', '--manifest', join(values.new, 'release-manifest.signed'), '--yes')
  await stopStack()
  const db = join(work, 'stack/updater.sqlite3')
  const original = execFileSync('sqlite3', [db, "SELECT hex(body) FROM documents WHERE channel='stable' AND kind='feed'"], { encoding: 'utf8' }).trim()
  const payload = Buffer.from(original, 'hex').toString('utf8').split('\n\n').slice(1).join('\n\n')
  const forgedKey = join(work, 'forged-key')
  execFileSync(join(values.updater, '.venv/bin/updater'), ['keygen', '--out', forgedKey], { stdio: 'ignore' })
  const forged = execFileSync(join(values.updater, '.venv/bin/python'), ['-c', `import sys; sys.path.insert(0, ${JSON.stringify(join(values.updater, 'src'))})
from pathlib import Path
from updater import signing
key = signing.load_private_key(Path(${JSON.stringify(join(forgedKey, 'release-signing.key'))}))
sys.stdout.write(signing.sign_document(sys.stdin.buffer.read(), [key]).hex())`], { input: payload, encoding: 'utf8' })
  execFileSync('sqlite3', [db, `UPDATE documents SET body = X'${forged}' WHERE channel='stable' AND kind='feed'`])
  await startStack()
  const refused = zb(['update'])
  check('zb update refuses a feed signed by an unpinned key', refused.status === 1 && /not signed by a pinned key/u.test(refused.stderr) && current() === v1, refused.stderr.trim())
  await stopStack()
  execFileSync('sqlite3', [db, `UPDATE documents SET body = X'${original}' WHERE channel='stable' AND kind='feed'`])
  await startStack()

  // Tampered download: GitHub serves a tarball whose bytes differ from the signed SHA-256.
  const served = join(releasesDir, newRelease.tag, cliOf(newRelease).name)
  rmSync(served)
  const bytes = readFileSync(join(values.new, cliOf(newRelease).name))
  bytes[Math.floor(bytes.length / 2)] ^= 0xff
  writeFileSync(served, bytes)
  const tampered = zb(['update'])
  check('zb update refuses a download that does not match the signed SHA-256', tampered.status === 1 && /SHA-256/u.test(tampered.stderr) && current() === v1, tampered.stderr.trim())
  rmSync(served)
  symlinkSync(join(resolve(values.new), cliOf(newRelease).name), served)

  // The notice: refreshed in the background at most once a day, printed at most once a day, and off with ZB_NO_UPDATE_CHECK.
  rmSync(checkFile, { force: true })
  const first = zbTty(['--version'])
  for (let i = 0; i < 60 && readCheck().latest !== v2; i++) await new Promise(done => { setTimeout(done, 500) })
  check('the first start schedules a background check without printing anything', !/is available/u.test(first.stdout) && readCheck().latest === v2, JSON.stringify(readCheck()))
  const second = zbTty(['--version'])
  const third = zbTty(['--version'])
  check('the next start prints the cached notice once', /Vantage .* is available \(you have .*\)\. Run "zb update" to install it\./u.test(second.stdout), second.stdout.trim().split('\n')[0])
  check('later starts the same day stay quiet', !/is available/u.test(third.stdout), third.stdout.trim().split('\n')[0])
  writeFileSync(checkFile, JSON.stringify({ ...readCheck(), noticeShownAt: Date.now() - 25 * 3_600_000, lastCheck: Date.now() - 25 * 3_600_000 }))
  const off = zbTty(['--version'], { ZB_NO_UPDATE_CHECK: '1' })
  check('ZB_NO_UPDATE_CHECK=1 turns the notice and the check off', !/is available/u.test(off.stdout) && readCheck().lastCheck < Date.now() - 24 * 3_600_000)
  const nextDay = zbTty(['--version'])
  check('a day later the notice appears again', /is available/u.test(nextDay.stdout))
  const piped = zb(['--version'])
  check('no notice when stderr is not a terminal', !/is available/u.test(piped.stderr))

  // The update.
  const github = () => JSON.parse(execFileSync('curl', ['-s', '--cacert', tls('ca.pem'), 'https://127.0.0.1:8444/__fake/log'], { encoding: 'utf8' })).requests
  const seen = github().length
  const update = zb(['update'])
  check(`zb update installs ${v2} from ${v1}`, update.status === 0 && current() === v2 && update.stdout.includes(`Updated zb ${v1} -> ${v2}.`), update.stdout.trim().split('\n').at(-1))
  const after = github().slice(seen)
  check('the download came from a short-lived object URL; the GitHub token stayed on the server',
    after.some(r => r.path.startsWith('/objects/') && !r.auth) && after.filter(r => r.path.startsWith('/repos/')).every(r => r.auth && r.agent.endsWith('-updater')))
  const again = zb(['update', '--check'])
  check('the new version reports itself up to date', again.status === 0 && again.stdout.includes(`${v2} is up to date`), again.stdout.trim())

  // Replay: the server answers with the older, validly signed (and not yet expired) feed from before v2 existed.
  await stopStack()
  const replayRoot = join(work, 'replay')
  mkdirSync(join(replayRoot, 'v1/channels/stable'), { recursive: true })
  writeFileSync(join(replayRoot, 'v1/channels/stable/feed'), firstFeed)
  const replay = spawn('python3', ['-c', `import functools, http.server, ssl, sys
handler = functools.partial(http.server.SimpleHTTPRequestHandler, directory=sys.argv[1])
server = http.server.HTTPServer(('127.0.0.1', 8443), handler)
context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER); context.load_cert_chain(sys.argv[2], sys.argv[3])
server.socket = context.wrap_socket(server.socket, server_side=True)
print('READY', flush=True); server.serve_forever()`, replayRoot, tls('server.pem'), tls('server.key')], { stdio: ['ignore', 'pipe', 'ignore'] })
  await new Promise(done => { replay.stdout.once('data', done) })
  const replayed = zb(['update', '--check'])
  replay.kill()
  check('zb update refuses an older signed feed replayed by the server', replayed.status === 1 && /older|floor/u.test(replayed.stderr),
    (replayed.stderr ?? '').trim())
} catch (error) {
  check('cli update e2e completed without errors', false, error instanceof Error ? error.stack : String(error))
} finally {
  if (stack !== undefined && stack.exitCode === null) await stopStack().catch(() => {})
}
const failed = results.filter(ok => !ok).length
console.log(`\n${results.length - failed}/${results.length} checks passed`)
rmSync(join(work, 'home'), { recursive: true, force: true })
process.exit(failed === 0 ? 0 : 1)
