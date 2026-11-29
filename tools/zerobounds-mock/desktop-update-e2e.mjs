#!/usr/bin/env node
/**
 * Desktop auto-update end to end: an older packaged AppImage finds a newer release on a local update
 * service, downloads it through the GitHub redirect from a local fake GitHub, verifies it against the
 * signed feed and installs it. Also: a staged rollout including and excluding the install, a pulled
 * version not offered, a forged feed and a tampered download refused, a downgrade refused and a signed
 * rollback offered. Run inside the loopback-only sandbox:
 *
 *   ZB_SANDBOX_UID=$(id -u) ZB_SANDBOX_GID=$(id -g) unshare -rnm tools/zerobounds-mock/desktop-sandbox.sh /tmp/zb-update-run \
 *     env -u HTTP_PROXY -u HTTPS_PROXY -u http_proxy -u https_proxy -u NODE_USE_ENV_PROXY \
 *     node tools/zerobounds-mock/desktop-update-e2e.mjs --old <release dir> --new <release dir> \
 *       --keys <dir with release-signing.key/.pub> --tls <dir with ca.pem, server.pem, server.key> \
 *       --updater ~/Documents/Updater --work /tmp/upd-e2e/desktop
 *
 * The release dirs are `scripts/release/release.mjs build` + `sign` outputs of two builds that seal
 * ZB_DESKTOP_UPDATE_URL=https://127.0.0.1:8443/, the test release and timestamp public keys (ZB_UPDATE_PUBLIC_KEYS,
 * ZB_UPDATE_TIMESTAMP_KEYS) and ZB_DESKTOP_TEST_ALLOW_REMOTE_DEBUGGING=1 (test builds only: packaged builds
 * otherwise quit on --remote-debugging-port, which this driver needs). --keys holds release-signing.key/.pub and
 * timestamp.key/.pub. The test CA is trusted only inside the throwaway HOME's NSS database; the keys are throwaway.
 */
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, copyFileSync, existsSync, createReadStream, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, rmSync, symlinkSync, writeFileSync, writeSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { inflateRawSync } from 'node:zlib'

const ROOT = new URL('../../', import.meta.url).pathname
const { values } = parseArgs({ options: { old: { type: 'string' }, new: { type: 'string' }, keys: { type: 'string' }, tls: { type: 'string' },
  updater: { type: 'string' }, work: { type: 'string' } } })
for (const name of ['old', 'new', 'keys', 'tls', 'updater', 'work']) if (!values[name]) throw new Error(`--${name} is required`)
const work = resolve(values.work)
rmSync(work, { recursive: true, force: true })
mkdirSync(work, { recursive: true })
const OUT = process.env.ZB_SMOKE_OUT ?? '/tmp/zb-update-shots'
mkdirSync(OUT, { recursive: true })

const pnpmDir = join(ROOT, 'node_modules/.pnpm')
const core = readdirSync(pnpmDir).filter(name => name.startsWith('playwright-core@')).sort().at(-1)
// The packaged app's fuses refuse Node's --inspect, so Playwright's electron.launch cannot attach; the renderers are
// driven over the Chromium DevTools protocol on loopback instead (test-only flag).
const { chromium } = createRequire(join(pnpmDir, core, 'node_modules/playwright-core/package.json'))('playwright-core')

const results = []
const check = (name, ok, detail = '') => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`) }
const manifest = dir => JSON.parse(readFileSync(join(dir, 'release-manifest.json'), 'utf8'))
const oldRelease = manifest(values.old)
const newRelease = manifest(values.new)
const desktopOf = release => release.artifacts.find(a => a.id === 'desktop-linux-x64')
const sha256 = file => new Promise((done, fail) => {
  const hash = createHash('sha256'); createReadStream(file).on('data', c => hash.update(c)).on('end', () => done(hash.digest('hex'))).on('error', fail)
})
const publicKey = readFileSync(join(values.keys, 'release-signing.pub'), 'utf8').trim()
const timestampKey = readFileSync(join(values.keys, 'timestamp.pub'), 'utf8').trim()
const tls = file => join(values.tls, file)

// ---- fake GitHub release folders (symlinks to the release outputs) ---------------------------
const releasesDir = join(work, 'stack', 'releases')
for (const [release, dir] of [[oldRelease, values.old], [newRelease, values.new]]) {
  const folder = join(releasesDir, release.tag)
  mkdirSync(folder, { recursive: true })
  for (const name of [...release.artifacts.map(a => a.name), 'SHA256SUMS', 'release-manifest.signed']) symlinkSync(join(resolve(dir), name), join(folder, name))
}

// ---- the update service and fake GitHub --------------------------------------------------------
let stack
const stackEnv = { ...process.env, SSL_CERT_FILE: tls('ca.pem') }
async function startStack() {
  stack = spawn(join(values.updater, '.venv/bin/python'), [join(values.updater, 'tests/e2e_stack.py'), '--work', join(work, 'stack'),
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

// ---- install ids on either side of a 30 % rollout ---------------------------------------------
const bucketIn = (id, version, rollout) => createHash('sha256').update(`rollout:${id}:${version}`).digest().readUInt32BE(0) * 100 < rollout * 2 ** 32
let idIn
let idOut
for (let n = 0; idIn === undefined || idOut === undefined; n++) {
  const id = n.toString(16).padStart(32, '0')
  if (bucketIn(id, newRelease.version, 30)) idIn ??= id
  else idOut ??= id
}

// ---- the installed (old) AppImage ---------------------------------------------------------------
const installed = join(work, 'Applications', 'vantage.AppImage')
mkdirSync(join(work, 'Applications'), { recursive: true })
copyFileSync(join(values.old, desktopOf(oldRelease).name), installed)
execFileSync('chmod', ['755', installed])
function extract(appImage, into) {
  mkdirSync(into, { recursive: true })
  execFileSync(appImage, ['--appimage-extract'], { cwd: into, stdio: 'ignore' })
  return join(into, 'squashfs-root', 'zerobounds-harness')
}
let executable = extract(installed, join(work, 'extracted-old'))

/** One launch with a fresh HOME (and update cache) and a chosen install id. */
async function launch(label, installId) {
  const home = mkdtempSync(join(work, `home-${label}-`))
  const userData = join(home, 'user-data')
  mkdirSync(join(home, '.zerobounds'), { recursive: true })
  mkdirSync(userData, { recursive: true })
  writeFileSync(join(userData, 'update-install-id'), installId)
  writeFileSync(join(home, '.zerobounds', '.credentials.yaml'), `version: 1\nrefs:\n  ZEROBOUNDS_API_KEY: ${process.env.ZB_MOCK_KEY ?? 'zbt_mock_key'}\n`, { mode: 0o600 })
  // Trust the test-only CA in this HOME's NSS database, which Chromium reads on Linux.
  const nss = join(home, '.pki', 'nssdb')
  mkdirSync(nss, { recursive: true })
  execFileSync('certutil', ['-d', `sql:${nss}`, '-N', '--empty-password'])
  execFileSync('certutil', ['-d', `sql:${nss}`, '-A', '-n', 'update-e2e-test-ca', '-t', 'C,,', '-i', tls('ca.pem')])
  const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, '.config'), XDG_CACHE_HOME: join(home, '.cache'), DSH_HOME: join(home, '.zerobounds'),
    APPIMAGE: installed, DSH_DESKTOP_OPEN_DEVTOOLS: '0', ELECTRON_ENABLE_LOGGING: '1',
    // The driver runs without the sandbox's proxy variables (its DevTools connection must be direct); the app gets them back.
    ...(process.env.ZB_SANDBOX_PROXY ? { HTTP_PROXY: process.env.ZB_SANDBOX_PROXY, HTTPS_PROXY: process.env.ZB_SANDBOX_PROXY,
      http_proxy: process.env.ZB_SANDBOX_PROXY, https_proxy: process.env.ZB_SANDBOX_PROXY, NODE_USE_ENV_PROXY: '1' } : {}),
    // A packaged build must ignore these; the e2e proves it by pointing them somewhere unreachable.
    ZB_DESKTOP_UPDATE_URL: 'https://127.0.0.1:9/', ZB_UPDATE_PUBLIC_KEYS: Buffer.alloc(32, 1).toString('base64') }
  delete env.ZEROBOUNDS_API_KEY
  const proxy = process.env.ZB_SANDBOX_PROXY
  const proc = spawn(executable, [`--user-data-dir=${userData}`, '--remote-debugging-port=0',
    ...(proxy ? [`--proxy-server=${proxy}`, '--proxy-bypass-list=<-loopback>'] : [])], { env, stdio: ['ignore', 'pipe', 'pipe'] })
  const logs = []
  proc.stdout.on('data', d => { logs.push(String(d)) })
  proc.stderr.on('data', d => { logs.push(String(d)) })
  const exited = new Promise(done => { proc.once('exit', code => { done(code) }) })
  const portFile = join(userData, 'DevToolsActivePort')
  for (let i = 0; i < 240 && !existsSync(portFile); i++) await new Promise(done => { setTimeout(done, 500) })
  if (!existsSync(portFile)) { proc.kill(); throw new Error(`${label}: the app did not start (no DevTools port); log: ${logs.join('').slice(-2000)}`) }
  const port = readFileSync(portFile, 'utf8').split('\n')[0]
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`)
  const pages = () => browser.contexts().flatMap(context => context.pages())
  let main
  for (let i = 0; i < 240 && main === undefined; i++) {
    main = pages().find(page => page.url().startsWith('dsh-app://app/'))
    if (main === undefined) await new Promise(done => { setTimeout(done, 500) })
  }
  if (main === undefined) throw new Error(`${label}: no workspace window`)
  await main.waitForFunction(() => typeof window.dshDesktop?.updates?.open === 'function', null, { timeout: 120_000 })
  return { proc, browser, pages, main, logs, exited, home, label }
}

/** The shell's update dialog: title, detail, technical details, buttons. */
const DIALOG = `(() => { const d = document.getElementById('dialog'); if (!d || d.hidden) return null;
  return { title: document.getElementById('title').textContent, detail: document.getElementById('detail').textContent,
    technical: document.getElementById('technical-details-content').textContent,
    buttons: [...document.querySelectorAll('#actions button')].map(b => b.textContent) } })()`
async function dialog(run, timeout = 60_000) {
  const until = Date.now() + timeout
  while (Date.now() < until) {
    for (const page of run.pages().filter(p => p.url().includes('update-dialog'))) {
      const found = await page.evaluate(DIALOG).catch(() => null)
      if (found && found.title !== 'Checking for updates…' && !/^Downloading|Verifying/u.test(found.title)) return found
    }
    await new Promise(done => { setTimeout(done, 500) })
  }
  return null
}
const click = async (run, label) => {
  for (const page of run.pages().filter(p => p.url().includes('update-dialog'))) {
    await page.evaluate(`[...document.querySelectorAll('#actions button')].find(b => b.textContent === ${JSON.stringify(label)})?.click()`).catch(() => {})
  }
}
const screen = name => {
  execFileSync('python3', ['-c', `from PIL import ImageGrab; ImageGrab.grab(xdisplay=${JSON.stringify(process.env.DISPLAY ?? ':99')}).save(${JSON.stringify(join(OUT, `${name}.png`))})`],
    { stdio: 'ignore' })
}
async function close(run) {
  writeFileSync(join(OUT, `${run.label}-app.log`), run.logs.join(''))
  await run.browser.close().catch(() => {})
  if (run.proc.exitCode === null) { run.proc.kill('SIGTERM'); await Promise.race([run.exited, new Promise(done => { setTimeout(done, 15_000) })]) }
  if (run.proc.exitCode === null) run.proc.kill('SIGKILL')
  rmSync(run.home, { recursive: true, force: true })
}
/** Ask the app to check (and, when something is offered, download); return the resulting dialog. */
async function openUpdates(run) {
  void run.main.evaluate(() => window.dshDesktop.updates.open()).catch(() => {})
  const shown = await dialog(run, 240_000)
  screen(run.label)
  return shown
}
const summary = d => (d === null ? 'no dialog' : `${d.title} | ${d.detail} | ${d.technical}`.replace(/\s+/gu, ' ').slice(0, 220))

const v1 = oldRelease.version
const v2 = newRelease.version
try {
  await startStack()
  updater('bootstrap', '--yes')
  updater('publish', v1, '--channel', 'beta', '--rollout', '100', '--manifest', join(values.old, 'release-manifest.signed'), '--yes')
  updater('publish', v2, '--channel', 'beta', '--rollout', '30', '--manifest', join(values.new, 'release-manifest.signed'), '--yes')
  console.log(`published ${v1} (100 %) and ${v2} (30 %) on beta; install ids in/out of the rollout: ${idIn} / ${idOut}`)

  // 1. Staged rollout: an install outside the 30 % is told it is up to date.
  let run = await launch('rollout-excluded', idOut)
  let shown = await openUpdates(run)
  check('rollout: an install outside the 30 % rollout is not offered the new version', shown?.title === 'You’re up to date', summary(shown))
  check('a packaged build ignores ZB_DESKTOP_UPDATE_URL / ZB_UPDATE_PUBLIC_KEYS at launch', shown?.title === 'You’re up to date')
  await close(run)

  // 2. Pulled: the release is withdrawn; even an install inside the rollout is not offered it.
  updater('pull', v2, '--yes')
  run = await launch('pulled', idIn)
  shown = await openUpdates(run)
  check('pull: a pulled version is not offered', shown?.title === 'You’re up to date', summary(shown))
  await close(run)
  updater('unpull', v2, '--yes')

  // 3. Forged feed: the server is made to serve a feed signed by another key (as a compromised server could).
  const forgedKey = join(work, 'forged-key')
  execFileSync(join(values.updater, '.venv/bin/updater'), ['keygen', '--out', forgedKey], { stdio: 'ignore' })
  await stopStack()
  const db = join(work, 'stack/updater.sqlite3')
  const original = execFileSync('sqlite3', [db, "SELECT hex(body) FROM documents WHERE channel='beta' AND kind='feed'"], { encoding: 'utf8' }).trim()
  const payload = Buffer.from(original, 'hex').toString('utf8').split('\n\n').slice(1).join('\n\n').replace(`"rollout":30`, '"rollout":100')
  const forged = execFileSync(join(values.updater, '.venv/bin/python'), ['-c', `import sys; sys.path.insert(0, ${JSON.stringify(join(values.updater, 'src'))})
from pathlib import Path
from updater import signing
key = signing.load_private_key(Path(${JSON.stringify(join(forgedKey, 'release-signing.key'))}))
sys.stdout.write(signing.sign_document(sys.stdin.buffer.read(), [key]).hex())`], { input: payload, encoding: 'utf8' })
  execFileSync('sqlite3', [db, `UPDATE documents SET body = X'${forged}' WHERE channel='beta' AND kind='feed'`])
  await startStack()
  run = await launch('forged-feed', idIn)
  shown = await openUpdates(run)
  check('signature: a feed signed by an unpinned key is refused', shown !== null && (/Could not check for updates/u.test(shown.title) || /not signed by a pinned key/u.test(summary(shown))), summary(shown))
  await close(run)
  await stopStack()
  execFileSync('sqlite3', [db, `UPDATE documents SET body = X'${original}' WHERE channel='beta' AND kind='feed'`])
  await startStack()

  // 4. Tampered download: GitHub serves a file whose bytes differ from the signed hashes.
  updater('rollout', v2, '100', '--channel', 'beta', '--yes')
  const served = join(releasesDir, newRelease.tag, desktopOf(newRelease).name)
  rmSync(served)
  copyFileSync(join(values.new, desktopOf(newRelease).name), served)
  // Tamper a block the differential download must fetch (one whose checksum the old file lacks).
  const blockmap = file => {
    const bytes = readFileSync(file)
    const size = bytes.readUInt32BE(bytes.length - 4)
    return JSON.parse(inflateRawSync(bytes.subarray(bytes.length - 4 - size, bytes.length - 4)).toString())
  }
  const oldSums = new Set(blockmap(join(values.old, desktopOf(oldRelease).name)).files.flatMap(f => f.checksums))
  let target
  for (const file of blockmap(join(values.new, desktopOf(newRelease).name)).files) {
    let offset = file.offset
    for (const [i, sum] of file.checksums.entries()) {
      if (!oldSums.has(sum) && file.sizes[i] > 16) { target = offset + Math.floor(file.sizes[i] / 2); break }
      offset += file.sizes[i]
    }
    if (target !== undefined) break
  }
  if (target === undefined) throw new Error('no changed block between the two AppImages')
  const fd = openSync(served, 'r+')
  const byte = Buffer.alloc(1)
  readSync(fd, byte, 0, 1, target)
  byte[0] ^= 0xff
  writeSync(fd, byte, 0, 1, target)
  closeSync(fd)
  run = await launch('tampered-download', idOut)
  shown = await openUpdates(run)
  const before = await sha256(installed)
  check('checksum: a download that does not match the signed feed is refused and nothing is installed',
    shown !== null && /Could not download/u.test(shown.detail + shown.title) && before === desktopOf(oldRelease).sha256, summary(shown))
  await close(run)
  rmSync(served)
  symlinkSync(join(resolve(values.new), desktopOf(newRelease).name), served)

  // 5. The update itself: inside the rollout (now 100 %), download through the GitHub redirect, verify, install.
  const githubLogBefore = JSON.parse(execFileSync('curl', ['-s', '--cacert', tls('ca.pem'), 'https://127.0.0.1:8444/__fake/log'], { encoding: 'utf8' })).requests.length
  run = await launch('update', idIn)
  shown = await openUpdates(run)
  check(`download: ${v2} is downloaded and verified, then offered for installation`, shown?.title === `Version ${v2} is ready to install`, summary(shown))
  if (shown !== null && shown.buttons.length > 0) await click(run, shown.buttons[0])  // the primary button: Install and Restart
  const exitCode = await Promise.race([run.exited, new Promise(done => { setTimeout(() => { done('timeout') }, 120_000) })])
  writeFileSync(join(OUT, 'update-app.log'), run.logs.join(''))
  await run.browser.close().catch(() => {})
  const after = await sha256(installed)
  check('install: the AppImage at $APPIMAGE was replaced by the new version and the app quit to restart', after === desktopOf(newRelease).sha256 && exitCode !== 'timeout',
    `exit=${exitCode}`)
  const github = JSON.parse(execFileSync('curl', ['-s', '--cacert', tls('ca.pem'), 'https://127.0.0.1:8444/__fake/log'], { encoding: 'utf8' })).requests.slice(githubLogBefore)
  const objectRequests = github.filter(r => r.path.startsWith('/objects/') || r.path.includes('/releases/download/'))
  check('the download went through the updater\'s redirect to the (fake) GitHub asset', objectRequests.length > 0,
    `${objectRequests.length} GitHub requests, ${objectRequests.filter(r => r.range).length} with Range (differential download)`)
  rmSync(run.home, { recursive: true, force: true })

  // 6. Downgrade refused: the new version is pulled without a rollback target; the install keeps it.
  rmSync(join(work, 'extracted-old'), { recursive: true, force: true })
  executable = extract(installed, join(work, 'extracted-new'))
  updater('pull', v2, '--yes')
  run = await launch('downgrade-refused', idIn)
  const asarDir = readdirSync(pnpmDir).filter(name => name.startsWith('@electron+asar@')).sort().at(-1)
  const asar = createRequire(import.meta.url)(join(pnpmDir, asarDir, 'node_modules/@electron/asar'))
  const version = JSON.parse(asar.extractFile(join(executable, '..', 'resources', 'app.asar'), 'package.json').toString()).version
  check('the replaced AppImage contains and runs the new version', version === v2, version)
  shown = await openUpdates(run)
  check(`downgrade: ${v1} is not offered to ${v2} without a signed rollback mark`, shown?.title === 'You’re up to date', summary(shown))
  await close(run)

  // 7. Rollback: with v1 marked as the rollback target, the install on the pulled v2 is offered v1.
  updater('rollback', v1, '--yes')
  run = await launch('rollback-offered', idIn)
  let presented
  for (let tries = 0; tries < 60 && presented?.phase !== 'available'; tries++) {
    presented = await run.main.evaluate(() => window.dshDesktop.updates.status())
    await new Promise(done => { setTimeout(done, 1000) })
  }
  check(`rollback: ${v1} is offered to an install on the pulled ${v2} once it is a signed rollback target`, presented?.phase === 'available' && presented?.version === v1,
    JSON.stringify(presented))
  await close(run)
} catch (error) {
  check('update e2e completed without errors', false, error instanceof Error ? error.stack : String(error))
} finally {
  if (stack !== undefined && stack.exitCode === null) await stopStack().catch(() => {})
  rmSync(join(work, 'extracted-old'), { recursive: true, force: true })
  rmSync(join(work, 'extracted-new'), { recursive: true, force: true })
}
const failed = results.filter(ok => !ok).length
console.log(`\n${results.length - failed}/${results.length} checks passed`)
process.exit(failed === 0 ? 0 : 1)
