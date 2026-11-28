#!/usr/bin/env node
/**
 * Browser smoke test of `zb web` against the local Zerobounds mock: the
 * usage pill renders, a chat turn streams, `/usage` prints the report, and the
 * pill turns amber past 80%, and the sidebar account spot (GET /me) shows the
 * signed-in account and signs out. Writes screenshots to $ZB_SMOKE_OUT
 * (default /tmp) and the account screenshots to $ZB_ACCOUNT_SHOTS (default
 * /tmp/zb-desktop-shots).
 * Needs a built tree and a Playwright Chromium in ~/.cache/ms-playwright.
 *
 * Usage: node tools/zerobounds-mock/web-smoke.mjs
 */
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const ROOT = new URL('../../', import.meta.url).pathname
const OUT = process.env.ZB_SMOKE_OUT ?? tmpdir()
const KEY = 'zbt_web_smoke_key'
const pnpmDir = join(ROOT, 'node_modules/.pnpm')
const core = readdirSync(pnpmDir).filter(name => name.startsWith('playwright-core@')).sort().at(-1)
const { chromium } = createRequire(join(pnpmDir, core, 'node_modules/playwright-core/package.json'))('playwright-core')

const home = mkdtempSync(join(tmpdir(), 'zb-web-home-'))
const work = mkdtempSync(join(tmpdir(), 'zb-web-work-'))
// A throwaway OS home whose XDG Documents folder receives the default workspace.
const fakeHome = mkdtempSync(join(tmpdir(), 'zb-web-oshome-'))
mkdirSync(join(fakeHome, '.config'), { recursive: true })
mkdirSync(join(fakeHome, 'Documents'))
writeFileSync(join(fakeHome, '.config/user-dirs.dirs'), 'XDG_DOCUMENTS_DIR="$HOME/Documents"\n')
const results = []
const check = (name, ok, detail = '') => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`) }

const mock = spawn(process.execPath, [join(ROOT, 'tools/zerobounds-mock/server.mjs'), '--port', '0', '--key', KEY], { stdio: ['ignore', 'pipe', 'inherit'] })
const base = await new Promise(resolve => mock.stdout.on('data', d => { const m = /listening on (\S+)/u.exec(String(d)); if (m) resolve(m[1]) }))
const mockRoot = base.replace('/api/v1', '')
// A key from the (mock) browser sign-in, stored as `zb login` stores it, so GET /me has a profile.
// ZEROBOUNDS_API_KEY stays set to the pasted key; the stored key takes precedence until sign-out.
const signedIn = (await (await fetch(`${mockRoot}/__mock/issue-key`, { method: 'POST', body: '{"client_name":"web-smoke"}' })).json()).api_key
const credentials = join(home, '.credentials.yaml')
writeFileSync(credentials, `version: 1\nrefs:\n  ZEROBOUNDS_API_KEY: ${signedIn}\n`, { mode: 0o600 })
const SHOTS = process.env.ZB_ACCOUNT_SHOTS ?? '/tmp/zb-desktop-shots'
mkdirSync(SHOTS, { recursive: true })
const web = spawn(process.execPath, [join(ROOT, 'apps/cli/lib/bin.js'), 'web', '--patch', join(ROOT, 'apps/web/tests/pin-browse-picker.overlay.yml'), '--no-open', '--port', '0'], {
  cwd: work, stdio: ['ignore', 'pipe', 'pipe'],
  env: { ...process.env, HOME: fakeHome, XDG_CONFIG_HOME: join(fakeHome, '.config'), DSH_HOME: home, ZEROBOUNDS_API_KEY: KEY, ZEROBOUNDS_BASE_URL: base },
})
let webErr = ''
web.stderr.on('data', d => { webErr += d })
const url = await new Promise((resolve, reject) => {
  const timer = setTimeout(() => { web.kill(); mock.kill(); reject(new Error(`web did not start: ${webErr}`)) }, 90_000)
  web.stdout.on('data', d => { const m = /(http:\/\/127\.0\.0\.1:\d+\/\?token=\S+)/u.exec(String(d)); if (m) { clearTimeout(timer); resolve(m[1]) } })
})
console.log(`web started (${url.replace(/token=\S+/u, 'token=<redacted>')})`)

const browser = await chromium.launch()
try {
  for (const scheme of ['light', 'dark']) {
    const page = await browser.newPage({ colorScheme: scheme, viewport: { width: 1280, height: 820 } })
    const errors = []
    page.on('pageerror', e => errors.push(String(e)))
    await page.goto(url)
    // First launch shows a preview notice.
    await page.getByRole('button', { name: 'Continue' }).click({ timeout: 20_000 }).catch(() => {})
    const pill = page.locator('[data-composer-stat="zerobounds-usage"]')
    if (scheme === 'light') {
      const title = await page.title()
      check('page title is Zerobounds Harness', title === 'Zerobounds Harness', title)
      await page.getByRole('button', { name: 'Choose workspace', exact: true }).click({ timeout: 30_000 })
      const picker = page.getByRole('dialog', { name: 'Select Workspace Directory' })
      await picker.waitFor({ timeout: 30_000 })
      await picker.getByRole('button', { name: 'Edit path', exact: true }).click()
      await picker.getByRole('textbox', { name: 'Edit path' }).fill(work)
      await page.keyboard.press('Enter')
      await picker.getByRole('button', { name: 'Open', exact: true }).click()
      await picker.waitFor({ state: 'hidden' })
      const editor = page.locator('[data-composer-input][contenteditable="true"]').first()
      await editor.waitFor({ timeout: 60_000 }).catch(async (error) => {
        await page.screenshot({ path: join(OUT, 'zb-web-failure.png') })
        throw error
      })
      await editor.click()
      await page.keyboard.type('Say hello')
      await page.keyboard.press('Enter')
      await page.getByText('Mock reply to: Say hello').first().waitFor({ timeout: 60_000 }).catch(async (error) => {
        await page.screenshot({ path: join(OUT, 'zb-web-failure.png') })
        throw error
      })
      check('a chat turn streams a reply from the mock', true)
      await pill.waitFor({ timeout: 30_000 })
      const text = await pill.innerText()
      check('composer pill shows session and weekly usage', /^zb · 5h [\d.]+% \(.+\) · week [\d.]+% \(.+\)/u.test(text), text)
      await editor.click()
      await page.keyboard.type('/usage')
      await page.keyboard.press('Enter')
      await page.getByText('5-hour window').first().waitFor({ timeout: 30_000 })
      check('/usage prints the full report in the conversation', true)
      const resetCalls = async (path) => (await (await fetch(`${mockRoot}/__mock/requests`)).json()).requests.filter(q => q.path === path).length
      const submit = async (line, done) => {
        await editor.click()
        await page.keyboard.press('ControlOrMeta+A')
        await page.keyboard.press('Backspace')
        await page.keyboard.type(line)
        await page.keyboard.press('Enter')
        // A slash-command menu may take the first Enter to accept the completion.
        for (let i = 0; i < 20 && !(await done()); i++) {
          if (i === 4) await page.keyboard.press('Enter')
          await page.waitForTimeout(500)
        }
        return done()
      }
      const asked = await submit('/usage-reset', async () => (await page.getByText(/You have 1 banked reset:/u).count()) > 0)
      check('/usage-reset asks for confirmation and spends nothing', asked && await resetCalls('/api/v1/usage/reset') === 0)
      const spent = await submit('/usage-reset confirm', async () => await resetCalls('/api/v1/usage/reset') === 1)
      check('/usage-reset confirm spends a banked reset', spent)
      if (!spent) await page.screenshot({ path: join(OUT, 'zb-web-failure.png') })
      await fetch(`${mockRoot}/__mock/state`, { method: 'POST', body: JSON.stringify({ sessionUsed: 870_000 }) })
      await pill.click()
      await page.waitForFunction(() => document.querySelector('[data-composer-stat="zerobounds-usage"]')?.getAttribute('data-level') === 'warn', null, { timeout: 30_000 })
      const toast = await page.waitForFunction(() => /You've used 8\d/u.test(document.body.innerText), null, { timeout: 10_000 }).then(() => true, () => false)
      check('pill turns to the warn level past 80% and a toast explains it', toast, await pill.innerText())
    } else {
      await pill.waitFor({ timeout: 60_000 }).catch(() => {})
    }
    const spot = page.locator('[data-zerobounds-account="wide"]')
    const shown = await spot.waitFor({ timeout: 30_000 }).then(() => true, () => false)
    const spotText = shown ? await spot.innerText() : ''
    check(`sidebar account spot shows the name and email (${scheme})`, shown && spotText.includes('Mock User') && spotText.includes('mock.user@example.com'), spotText.replaceAll('\n', ' | '))
    await page.screenshot({ path: join(OUT, `zb-web-${scheme}.png`) })
    await page.screenshot({ path: join(SHOTS, `web-account-${scheme}.png`) })
    if (scheme === 'dark' && shown) {
      await spot.getByRole('button', { name: 'Sign out' }).click()
      const gone = await spot.waitFor({ state: 'detached', timeout: 15_000 }).then(() => true, () => false)
      check('Sign out hides the account spot and removes the stored key', gone && !readFileSync(credentials, 'utf8').includes(signedIn))
    }
    check(`no page errors (${scheme})`, errors.length === 0, errors.join('; '))
    await page.close()
  }
} finally {
  await browser.close()
  web.kill('SIGINT')
  mock.kill()
  await new Promise(resolve => setTimeout(resolve, 1500))
  rmSync(home, { recursive: true, force: true })
  rmSync(work, { recursive: true, force: true })
  rmSync(fakeHome, { recursive: true, force: true })
}
const failed = results.filter(ok => !ok).length
console.log(`\n${results.length - failed}/${results.length} checks passed; screenshots in ${OUT}`)
process.exit(failed === 0 ? 0 : 1)
