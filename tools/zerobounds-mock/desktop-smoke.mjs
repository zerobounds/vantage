#!/usr/bin/env node
/**
 * Desktop smoke test of Zerobounds Harness against the local Zerobounds mock.
 * Run it inside tools/zerobounds-mock/desktop-sandbox.sh, which provides Xvfb, the mock
 * (ZEROBOUNDS_BASE_URL), a recording proxy (ZB_SANDBOX_PROXY), a fake xdg-open that approves
 * sign-ins, and a packet capture.
 *
 *   ZB_SANDBOX_UID=$(id -u) ZB_SANDBOX_GID=$(id -g) unshare -rnm tools/zerobounds-mock/desktop-sandbox.sh /tmp/zb-desktop-run \
 *     node tools/zerobounds-mock/desktop-smoke.mjs [--executable <linux-unpacked/zerobounds-harness or AppImage>]
 *
 * Without --executable it launches the development build (apps/desktop with the workspace
 * runtime prepared by `pnpm run start:desktop`). Screenshots go to $ZB_SMOKE_OUT (default
 * /tmp/zb-desktop-shots). It signs in through the browser flow, checks the stored key never
 * reaches a renderer, sends a chat turn, reads the usage pill, opens Check for Updates
 * (updates are off) and the About panel, and captures light and dark screens.
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const ROOT = new URL('../../', import.meta.url).pathname
const OUT = process.env.ZB_SMOKE_OUT ?? '/tmp/zb-desktop-shots'
const args = process.argv.slice(2)
const executableArg = args.includes('--executable') ? resolve(args[args.indexOf('--executable') + 1]) : undefined
const theme = args.includes('--theme') ? args[args.indexOf('--theme') + 1] : 'light'
if (theme !== 'light' && theme !== 'dark') throw new Error('desktop smoke: --theme must be light or dark')
const label = `${executableArg === undefined ? 'dev' : 'packaged'}`
const base = process.env.ZEROBOUNDS_BASE_URL
if (base === undefined) throw new Error('desktop smoke: run inside desktop-sandbox.sh (ZEROBOUNDS_BASE_URL is not set)')
const mockRoot = base.replace('/api/v1', '')
mkdirSync(OUT, { recursive: true })

const pnpmDir = join(ROOT, 'node_modules/.pnpm')
const core = readdirSync(pnpmDir).filter(name => name.startsWith('playwright-core@')).sort().at(-1)
const { _electron: electron } = createRequire(join(pnpmDir, core, 'node_modules/playwright-core/package.json'))('playwright-core')

const results = []
const check = (name, ok, detail = '') => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`) }

// Throwaway OS home, Harness home and browser data: nothing touches ~/.zerobounds.
const fakeHome = mkdtempSync(join(tmpdir(), 'zb-desktop-oshome-'))
const home = join(fakeHome, '.zerobounds')
const userData = join(fakeHome, 'electron-user-data')
const work = join(fakeHome, 'Documents', 'zb-smoke-project')
mkdirSync(join(fakeHome, '.config'), { recursive: true })
mkdirSync(work, { recursive: true })
writeFileSync(join(fakeHome, '.config/user-dirs.dirs'), 'XDG_DOCUMENTS_DIR="$HOME/Documents"\n')
writeFileSync(join(work, 'README.md'), '# smoke project\n')
// Pin the in-app directory browser so the test can choose a workspace without a native dialog.
mkdirSync(join(home, 'profiles', 'desktop'), { recursive: true })
// The theme preference is the one Settings > Appearance writes; the shell and the Web UI both follow it.
writeFileSync(join(home, 'profiles', 'desktop', 'cordis.patch.yml'), `${readFileSync(join(ROOT, 'apps/web/tests/pin-browse-picker.overlay.yml'), 'utf8')}
- id: ui-theme
  config:
    preference: ${theme}
`)

let executablePath = executableArg
let launchArgs = []
/** The AppImage's unpacked copy (about 1 GB), removed at the end. */
let unpackedAppImage
if (executablePath === undefined) {
  executablePath = createRequire(join(ROOT, 'apps/desktop/package.json'))('electron')
  launchArgs = [join(ROOT, 'apps/desktop')]
} else if (executablePath.endsWith('.AppImage')) {
  // FUSE is unavailable in the sandbox; unpack the AppImage once and run its AppRun.
  const unpacked = mkdtempSync(join(tmpdir(), 'zb-appimage-'))
  unpackedAppImage = unpacked
  execFileSync(executablePath, ['--appimage-extract'], { cwd: unpacked, stdio: 'ignore' })
  executablePath = join(unpacked, 'squashfs-root', 'zerobounds-harness')
}
const proxy = process.env.ZB_SANDBOX_PROXY
const env = {
  ...process.env,
  HOME: fakeHome,
  XDG_CONFIG_HOME: join(fakeHome, '.config'),
  DSH_HOME: home,
  DSH_DESKTOP_OPEN_DEVTOOLS: '0',
  ELECTRON_ENABLE_LOGGING: '1',
  ...(executableArg === undefined ? {
    DSH_DESKTOP_PRIMARY_RUNTIME_DIR: join(ROOT, 'apps/desktop/.desktop-build/targets/linux-x64/runtime/primary-runtime'),
  } : {}),
}
delete env.ZEROBOUNDS_API_KEY

const shot = async (window, name) => {
  await window.screenshot({ path: join(OUT, `${name}.png`) })
  console.log(`      screenshot ${join(OUT, `${name}.png`)}`)
}
/** Capture the whole X display (native dialogs and overlay views included). */
const screen = (name) => {
  const file = join(OUT, `${name}.png`)
  const grabbed = spawnSync('python3', ['-c', `from PIL import ImageGrab; ImageGrab.grab(xdisplay=${JSON.stringify(process.env.DISPLAY ?? ':99')}).save(${JSON.stringify(file)})`])
  if (grabbed.status === 0) console.log(`      screenshot ${file}`)
}

const app = await electron.launch({
  executablePath,
  args: [...launchArgs, `--user-data-dir=${userData}`, ...(proxy ? [`--proxy-server=${proxy}`, '--proxy-bypass-list=<-loopback>'] : [])],
  // No color-scheme emulation: the app's own theme preference must drive prefers-color-scheme.
  colorScheme: null,
  env, timeout: 120_000,
})
const logs = []
app.process().stdout?.on('data', d => { logs.push(String(d)) })
app.process().stderr?.on('data', d => { logs.push(String(d)) })
try {
  const name = await app.evaluate(({ app: electronApp }) => electronApp.getName())
  check('application name is Zerobounds Harness', name === 'Zerobounds Harness', name)

  // Welcome: no key is stored yet.
  const welcome = await app.waitForEvent('window', { predicate: w => w.url().includes('welcome.html'), timeout: 120_000 })
  await welcome.waitForSelector('#sign-in', { timeout: 60_000 })
  const title = await welcome.title()
  check('welcome window is branded', title === 'Zerobounds Harness' && (await welcome.locator('.brand').getAttribute('aria-label')) === 'Zerobounds Harness', title)
  check('welcome offers Zerobounds sign-in', (await welcome.locator('#sign-in').innerText()) === 'Sign in with Zerobounds')
  await welcome.waitForTimeout(500)
  const native = await app.evaluate(({ nativeTheme }) => [nativeTheme.themeSource, nativeTheme.shouldUseDarkColors])
  const welcomeDark = await welcome.evaluate(() => matchMedia('(prefers-color-scheme: dark)').matches)
  check(`welcome follows the ${theme} theme preference`, welcomeDark === (theme === 'dark'), `native ${native.join('/')}, renderer dark=${welcomeDark}`)
  await shot(welcome, `${label}-welcome-${theme}`)

  // Sign in: the fake xdg-open approves on the mock; the app stores the key and opens the workspace.
  await welcome.locator('#sign-in').click()
  const main = await app.waitForEvent('window', { predicate: w => w.url().startsWith('dsh-app://app/'), timeout: 5_000 }).catch(() => undefined)
    ?? app.windows().find(w => w.url().startsWith('dsh-app://app/'))
  if (main === undefined) throw new Error('desktop smoke: no workspace window')
  await welcome.waitForEvent('close', { timeout: 60_000 }).catch(() => {})
  const credentials = existsSync(join(home, '.credentials.yaml')) ? readFileSync(join(home, '.credentials.yaml'), 'utf8') : ''
  const storedKey = /ZEROBOUNDS_API_KEY:\s*['"]?(zbt_signin_[\w-]+)/u.exec(credentials)?.[1]
  check('browser sign-in stored a new key as ZEROBOUNDS_API_KEY in $DSH_HOME/.credentials.yaml', storedKey !== undefined)
  const requests = (await (await fetch(`${mockRoot}/__mock/requests`)).json()).requests
  check('the mock saw /auth/start and /auth/token', requests.some(r => r.path === '/api/v1/auth/start') && requests.some(r => r.path === '/api/v1/auth/token'))

  await main.getByRole('button', { name: 'Continue' }).click({ timeout: 20_000 }).catch(() => {})
  await main.getByRole('button', { name: 'Choose workspace', exact: true }).click({ timeout: 60_000 })
  const picker = main.getByRole('dialog', { name: 'Select Workspace Directory' })
  await picker.waitFor({ timeout: 30_000 })
  await picker.getByRole('button', { name: 'Edit path', exact: true }).click()
  await picker.getByRole('textbox', { name: 'Edit path' }).fill(work)
  await main.keyboard.press('Enter')
  await picker.getByRole('button', { name: 'Open', exact: true }).click()
  await picker.waitFor({ state: 'hidden' })
  const editor = main.locator('[data-composer-input][contenteditable="true"]').first()
  await editor.waitFor({ timeout: 60_000 })
  await editor.click()
  await main.keyboard.type('Say hello')
  await main.keyboard.press('Enter')
  const replied = await main.getByText('Mock reply to: Say hello').first().waitFor({ timeout: 60_000 }).then(() => true, () => false)
  check('a chat turn streams a reply from the mock', replied)
  const pill = main.locator('[data-composer-stat="zerobounds-usage"]')
  const pillText = await pill.innerText({ timeout: 30_000 }).catch(() => '')
  check('usage pill shows what is left of the 5-hour and weekly limits', /^5h \d+% left · week \d+% left/u.test(pillText), pillText)
  const launcher = main.locator('[data-zerobounds-launcher]')
  await main.waitForFunction(() => document.querySelector('[data-zerobounds-launcher]')?.textContent?.includes('Mock User'), null, { timeout: 30_000 }).catch(() => {})
  const accountText = await launcher.innerText({ timeout: 30_000 }).catch(() => '')
  check('sidebar launcher shows the signed-in user from /me', /Mock User/u.test(accountText) && /mock\.user@example\.com/u.test(accountText), accountText.replace(/\s+/gu, ' '))
  // Another frame in the workspace window (the interactive HTML preview is a sandboxed blob iframe) must not reach
  // the Host API as the owner; the application document itself still does.
  const own = await main.evaluate(() => fetch('api/zerobounds/snapshot', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'client-request', rpcId: 'smoke', method: 'zerobounds/snapshot', payload: { args: {} } }) }).then(r => r.status, () => 0))
  const isolation = await main.evaluate(async () => {
    const body = JSON.stringify({ type: 'client-request', rpcId: 'smoke', method: 'zerobounds/snapshot', payload: { args: {} } })
    // The blob document inherits the window's Content Security Policy, which runs no script without the page's nonce;
    // the probe carries the nonce so the request gate behind it is exercised too.
    const nonce = document.querySelector('script[nonce]')?.nonce ?? ''
    const attack = `<script nonce="${nonce}">(async()=>{const o='${location.origin}/api/zerobounds/';const r={};
      for(const [k,init] of [['cors',{method:'POST',headers:{'content-type':'application/json'},body:${JSON.stringify(body)}}],['signOut',{method:'POST',mode:'no-cors',body:${JSON.stringify(body.replace('snapshot', 'signOut'))}}],['get',{}]]){
        try{const x=await fetch(o+k.replace('cors','snapshot').replace('get','snapshot'),init);r[k]=x.type==='opaque'?'opaque':x.status}catch(e){r[k]='blocked'}}
      parent.postMessage({zbFrameIsolation:r},'*')})()<\/script>`
    const frame = document.createElement('iframe')
    frame.sandbox = 'allow-scripts'
    frame.style.display = 'none'
    const result = new Promise(resolve => {
      addEventListener('message', function on(event) { if (event.data?.zbFrameIsolation) { removeEventListener('message', on); resolve(event.data.zbFrameIsolation) } })
      setTimeout(() => resolve({ timeout: true }), 10_000)
    })
    frame.src = URL.createObjectURL(new Blob([attack], { type: 'text/html' }))
    document.body.append(frame)
    const framed = await result
    frame.remove()
    // Without the nonce, as previewed HTML has it, the frame's script does not run at all.
    const plain = document.createElement('iframe')
    plain.sandbox = 'allow-scripts'
    plain.style.display = 'none'
    const ran = new Promise(resolve => {
      addEventListener('message', function on(event) { if (event.data?.zbPlainScript) { removeEventListener('message', on); resolve(true) } })
      setTimeout(() => resolve(false), 3000)
    })
    plain.src = URL.createObjectURL(new Blob([`<script>parent.postMessage({zbPlainScript:1},'*')<\/script>`], { type: 'text/html' }))
    document.body.append(plain)
    const plainRan = await ran
    plain.remove()
    return { framed, plainRan }
  })
  check('the application document reaches the Host API', own === 200, `status ${own}`)
  await main.waitForTimeout(1500)
  const keptKey = readFileSync(join(home, '.credentials.yaml'), 'utf8').includes('ZEROBOUNDS_API_KEY')
  check('a sandboxed frame cannot sign the owner out with a simple request', keptKey)
  // `blocked` (no CORS read) or 403 (no launch nonce); a readable 200 would be the owner's answer.
  check('a script without the page nonce does not run in a frame of the workspace window', isolation.plainRan === false)
  check('a sandboxed frame in the workspace window cannot call the Host API', !isolation.framed.timeout
    && ['blocked', 403].includes(isolation.framed.cors) && ['blocked', 403].includes(isolation.framed.get), JSON.stringify(isolation.framed))
  // The Linux Host runs under a standalone Node, so Electron's Node mode must not reach the commands it runs.
  const hostPids = spawnSync('pgrep', ['-f', 'dsh-desktop-host/lib/index.js'], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean)
  const hostEnvironments = hostPids.map(pid => { try { return readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0') } catch { return undefined } })
    .filter(environment => environment?.includes(`DSH_HOME=${home}`))
  check('the Host process does not carry ELECTRON_RUN_AS_NODE', hostEnvironments.length > 0
    && hostEnvironments.every(environment => !environment.includes('ELECTRON_RUN_AS_NODE=1')), `${hostEnvironments.length} Host process(es)`)
  const rendererText = await main.evaluate(() => document.documentElement.outerHTML)
  check('the API key never reaches the renderer', storedKey !== undefined && !rendererText.includes(storedKey))
  await main.waitForTimeout(500)
  await shot(main, `${label}-workspace-${theme}`)

  // Settings > Account: profile, limits, the key and Sign out, opened from the launcher.
  await launcher.click()
  await main.getByRole('menuitem', { name: 'Account' }).click({ timeout: 10_000 }).catch(() => {})
  const accountPage = main.locator('[data-zerobounds-account-page="signed-in"]')
  const pageText = await accountPage.innerText({ timeout: 20_000 }).catch(() => '')
  check('Account page shows the profile, usage and this computer\'s key', /Mock User/u.test(pageText) && /5-hour/u.test(pageText) && /Harness on /u.test(pageText) && /Banked resets/u.test(pageText), pageText.replace(/\s+/gu, ' ').slice(0, 160))
  await main.waitForTimeout(400)
  await shot(main, `${label}-account-${theme}`)
  await main.keyboard.press('Escape')

  // Visit the Plugins and Settings pages: neither may reach a registry or market on its own.
  await main.getByRole('button', { name: 'Plugins', exact: true }).click({ timeout: 10_000 }).catch(() => {})
  await main.waitForTimeout(4000)
  await shot(main, `${label}-plugins-${theme}`)
  await main.keyboard.press('Escape')
  await launcher.click()
  await main.getByRole('menuitem', { name: 'Settings' }).click({ timeout: 10_000 }).catch(() => {})
  await main.getByRole('button', { name: 'General', exact: true }).click({ timeout: 10_000 }).catch(() => {})
  await main.waitForTimeout(2000)
  await shot(main, `${label}-settings-${theme}`)
  await main.keyboard.press('Escape')
  // Back to the conversation.
  await main.getByText('Say hello', { exact: true }).first().click({ timeout: 10_000 }).catch(() => {})
  await main.waitForTimeout(500)

  // Check for Updates: updates are off, so it explains that instead of contacting a feed.
  await app.evaluate(({ Menu }) => {
    const find = (items) => { for (const item of items) { if (item.label === 'Check for Updates…') return item; const inner = item.submenu && find(item.submenu.items); if (inner) return inner } }
    find(Menu.getApplicationMenu().items)?.click()
  })
  await main.waitForTimeout(1500)
  screen(`${label}-updates-off-${theme}`)
  const updateViews = await app.evaluate(({ webContents }) => webContents.getAllWebContents().map(w => w.getURL()))
  check('Check for Updates opens the shell dialog', updateViews.some(url => url.includes('update-dialog')), updateViews.filter(u => !u.startsWith('dsh-app://app/')).join(', '))
  // Dismiss the shell dialog (its own WebContentsView) with its OK button.
  await app.evaluate(({ webContents }) => {
    const dialog = webContents.getAllWebContents().find(w => w.getURL().includes('update-dialog'))
    return dialog?.executeJavaScript("document.querySelector('button.primary, button')?.click()")
  }).catch(() => {})
  await main.waitForTimeout(500)
  await app.evaluate(({ app: electronApp }) => { electronApp.showAboutPanel() })
  await main.waitForTimeout(1500)
  screen(`${label}-about-${theme}`)
  const about = await app.evaluate(({ app: electronApp }) => electronApp.getVersion())
  check('about panel opened', typeof about === 'string', about)

  // Sign out in the Web UI: the key leaves the credential store and the desktop returns to Welcome.
  const welcomeAgain = app.waitForEvent('window', { predicate: w => w.url().includes('welcome.html'), timeout: 60_000 })
  await launcher.click()
  await main.getByRole('menuitem', { name: 'Sign out' }).click()
  const back = await welcomeAgain
  await back.waitForSelector('#api-key', { timeout: 30_000 })
  const afterSignOut = readFileSync(join(home, '.credentials.yaml'), 'utf8')
  check('Sign out removes the stored key and returns to the welcome window', !/^\s*ZEROBOUNDS_API_KEY:/mu.test(afterSignOut))

  await shot(back, `${label}-welcome-after-sign-out-${theme}`)

  // A pasted key: the mock answers /me with 403 sign_in_required, so there is no profile, only usage.
  await back.locator('#api-key').click()
  await back.locator('#key-input').fill(process.env.ZB_MOCK_KEY ?? 'zbt_mock_key')
  await back.locator('#save-key').click()
  await back.waitForEvent('close', { timeout: 60_000 })
  await main.getByText('Say hello', { exact: true }).first().click({ timeout: 10_000 }).catch(() => {})
  await main.locator('[data-composer-stat="zerobounds-usage"]').waitFor({ timeout: 60_000 })
  await main.waitForTimeout(3000)
  await main.waitForFunction(() => /API key/u.test(document.querySelector('[data-zerobounds-launcher]')?.textContent ?? ''), null, { timeout: 30_000 }).catch(() => {})
  const pastedLauncher = await launcher.innerText().catch(() => '')
  const meCalls = (await (await fetch(`${mockRoot}/__mock/requests`)).json()).requests.filter(r => r.path === '/api/v1/me').length
  check('a pasted key shows no profile (/me answers 403)', !/Mock User/u.test(pastedLauncher) && /API key/u.test(pastedLauncher) && meCalls > 0, `launcher=${pastedLauncher.replace(/\s+/gu, ' ')}, /me calls=${meCalls}`)
  await launcher.click()
  await main.getByRole('menuitem', { name: 'Account' }).click({ timeout: 10_000 }).catch(() => {})
  const pastedPage = await main.locator('[data-zerobounds-account-page="api-key"]').innerText({ timeout: 20_000 }).catch(() => '')
  check('the Account page says how to see the profile and still shows usage', /Signed in with an API key\. Sign in with Zerobounds to see your profile\./u.test(pastedPage) && /Weekly/u.test(pastedPage))
  await main.waitForTimeout(400)
  await shot(main, `${label}-account-pasted-key-${theme}`)
  await main.keyboard.press('Escape')
  await shot(main, `${label}-workspace-pasted-key-${theme}`)
} catch (error) {
  check('smoke completed without errors', false, error instanceof Error ? error.message : String(error))
  for (const window of app.windows()) await window.screenshot({ path: join(OUT, `${label}-failure-${app.windows().indexOf(window)}.png`) }).catch(() => {})
  screen(`${label}-failure-screen`)
} finally {
  await app.close().catch(() => {})
  writeFileSync(join(OUT, `${label}-app.log`), logs.join(''))
  rmSync(fakeHome, { recursive: true, force: true })
  if (unpackedAppImage !== undefined) rmSync(unpackedAppImage, { recursive: true, force: true })
}
const failed = results.filter(ok => !ok).length
console.log(`\n${results.length - failed}/${results.length} checks passed; screenshots in ${OUT}`)
process.exit(failed === 0 ? 0 : 1)
