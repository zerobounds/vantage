#!/usr/bin/env node
/**
 * Browser smoke test of `zb web` against the local Zerobounds mock: the
 * usage pill renders, a chat turn streams, `/usage` prints the report, and the
 * pill turns amber past 80%; the sidebar launcher shows the signed-in account
 * (GET /me); Settings > Account shows usage and spends a banked reset after
 * confirming; and the in-app sign-in works without a terminal: Sign out, Sign
 * in with Zerobounds (a new tab approves, the Host's loopback callback stores
 * the key), Use a code instead, and Add an API key. Writes screenshots to
 * $ZB_SMOKE_OUT (default /tmp) and the account screenshots to $ZB_ACCOUNT_SHOTS
 * (default /tmp/zb-desktop-shots). The memory checks are in notes-smoke.mjs; their screenshots go to
 * $ZB_NOTES_SHOTS (default /tmp/zb-notes-shots), as do the announcement banner's (announcements-smoke.mjs).
 * Needs a built tree and a Playwright Chromium in ~/.cache/ms-playwright.
 *
 * Usage: node tools/zerobounds-mock/web-smoke.mjs
 */
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { notesSmoke } from './notes-smoke.mjs'
import { announcementsSmoke } from './announcements-smoke.mjs'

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
// No ZEROBOUNDS_API_KEY in the environment: signing out leaves no key at all.
const signedIn = (await (await fetch(`${mockRoot}/__mock/issue-key`, { method: 'POST', body: '{"client_name":"web-smoke"}' })).json()).api_key
const credentials = join(home, '.credentials.yaml')
writeFileSync(credentials, `version: 1\nrefs:\n  ZEROBOUNDS_API_KEY_ORIGIN: ${new URL(base).origin}\n  ZEROBOUNDS_API_KEY: ${signedIn}\n`, { mode: 0o600 })
const SHOTS = process.env.ZB_ACCOUNT_SHOTS ?? '/tmp/zb-desktop-shots'
mkdirSync(SHOTS, { recursive: true })
const web = spawn(process.execPath, [join(ROOT, 'apps/cli/lib/bin.js'), 'web', '--patch', join(ROOT, 'apps/web/tests/pin-browse-picker.overlay.yml'), '--no-open', '--port', '0'], {
  cwd: work, stdio: ['ignore', 'pipe', 'pipe'],
  env: { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => name !== 'ZEROBOUNDS_API_KEY')), HOME: fakeHome, XDG_CONFIG_HOME: join(fakeHome, '.config'), DSH_HOME: home, ZEROBOUNDS_BASE_URL: base },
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
  // One browser profile for both schemes: the launch token in the URL works once, and the second
  // visit is let in by the cookie the first one received.
  const context = await browser.newContext({ viewport: { width: 1280, height: 820 } })
  for (const scheme of ['light', 'dark']) {
    const page = await context.newPage()
    await page.emulateMedia({ colorScheme: scheme })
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
      check('composer pill shows what is left of the 5-hour and weekly limits', /^5h \d+% left · week \d+% left/u.test(text), text)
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
    const launcher = page.locator('[data-zerobounds-launcher]')
    const named = async () => (await launcher.innerText().catch(() => '')).includes('Mock User')
    const shown = await page.waitForFunction(() => document.querySelector('[data-zerobounds-launcher]')?.textContent?.includes('Mock User'), null, { timeout: 30_000 }).then(() => true, () => false)
    const launcherText = shown ? await launcher.innerText() : ''
    check(`sidebar launcher shows the name and email (${scheme})`, shown && launcherText.includes('mock.user@example.com'), launcherText.replaceAll('\n', ' | '))
    await page.screenshot({ path: join(OUT, `zb-web-${scheme}.png`) })
    await page.screenshot({ path: join(SHOTS, `web-account-${scheme}.png`) })
    const openAccount = async () => {
      await launcher.click()
      await page.getByRole('menuitem', { name: /^(Account|Sign in)$/u }).click()
      return page.locator('[data-zerobounds-account-page]')
    }
    const closeSettings = async () => { await page.keyboard.press('Escape'); await page.waitForTimeout(300) }
    if (scheme === 'light' && shown) {
      await fetch(`${mockRoot}/__mock/state`, { method: 'POST', body: JSON.stringify({ sessionUsed: 380_000, resetCredits: 1 }) })
      const account = await openAccount()
      await account.getByText('Banked resets').waitFor({ timeout: 15_000 })
      await page.waitForFunction(() => /1 banked reset/u.test(document.querySelector('[data-zerobounds-account-page]')?.textContent ?? ''), null, { timeout: 15_000 })
      const text = await account.innerText()
      check('Account page shows profile, usage with exact numbers, the key and Sign out',
        text.includes('Mock User') && /5-hour\s+62% left/u.test(text) && /620K of 1M tokens left · Resets in/u.test(text)
          && text.includes('Harness on web-smoke') && /Expires/u.test(text) && text.includes('Sign out'), text.replaceAll('\n', ' | ').slice(0, 300))
      await page.screenshot({ path: join(SHOTS, `web-account-page-${scheme}.png`) })
      const resets = async () => (await (await fetch(`${mockRoot}/__mock/requests`)).json()).requests.filter(q => q.path === '/api/v1/usage/reset').length
      const before = await resets()
      await account.getByRole('button', { name: 'Use a reset' }).click()
      const confirm = page.getByRole('dialog', { name: 'Use a reset?' })
      await confirm.waitFor({ timeout: 5000 })
      await page.screenshot({ path: join(SHOTS, `web-use-reset-${scheme}.png`) })
      check('Use a reset asks first and spends nothing yet', await resets() === before)
      await confirm.getByRole('button', { name: 'Use reset' }).click()
      const spentOne = await account.getByText(/Reset used\./u).waitFor({ timeout: 10_000 }).then(() => true, () => false)
      check('confirming spends one banked reset', spentOne && await resets() === before + 1)
      await closeSettings()
    }
    if (scheme === 'dark' && shown) {
      const storedKey = () => /ZEROBOUNDS_API_KEY:\s*['"]?(zbt_[\w-]+)/u.exec(readFileSync(credentials, 'utf8'))?.[1]
      // Sign out from the launcher: the key leaves this computer and the Account page offers to sign in.
      await launcher.click()
      await page.getByRole('menuitem', { name: 'Sign out' }).click()
      const account = page.locator('[data-zerobounds-account-page="signed-out"]')
      const signedOut = await account.waitFor({ timeout: 15_000 }).then(() => true, () => false)
      check('Sign out removes the stored key and shows the sign-in choices', signedOut && storedKey() === undefined && !(await named()))
      await page.screenshot({ path: join(SHOTS, `web-signed-out-${scheme}.png`) })
      // Sign in with Zerobounds: the click opens a tab that becomes the approval page; approving there
      // redirects to the Host's loopback callback, and this page updates on its own.
      const popup = page.waitForEvent('popup', { timeout: 15_000 })
      await account.getByRole('button', { name: 'Sign in with Zerobounds' }).click()
      const approval = await popup
      await approval.waitForURL(/\/connect\/[\w-]+$/u, { timeout: 15_000 })
      await page.screenshot({ path: join(SHOTS, `web-sign-in-waiting-${scheme}.png`) })
      await approval.getByRole('link', { name: 'Approve' }).click()
      await approval.waitForURL(/\/connect\/done/u, { timeout: 15_000 })
      const browserIn = await page.waitForFunction(() => document.querySelector('[data-zerobounds-account-page="signed-in"]') !== null, null, { timeout: 20_000 }).then(() => true, () => false)
      const issued = storedKey()
      check('Sign in with Zerobounds (browser) signs in without a terminal', browserIn && issued?.startsWith('zbt_signin_') === true && await named())
      check('the new key never reaches the page', issued !== undefined && !(await page.content()).includes(issued))
      await approval.close()
      // Sign out from the Account page, then use the signed-out home and a device code.
      await page.locator('[data-zerobounds-account-page]').getByRole('button', { name: 'Sign out' }).click()
      await account.waitFor({ timeout: 15_000 })
      await closeSettings()
      await page.getByRole('button', { name: /New session/iu }).first().click().catch(() => {})
      const home = page.locator('[data-zerobounds-sign-in-panel="home"]')
      const homeShown = await home.waitFor({ timeout: 15_000 }).then(() => true, () => false)
      check('signed out, the home shows Sign in to Harness', homeShown && (await home.innerText()).includes('Sign in to Harness'))
      await page.screenshot({ path: join(SHOTS, `web-signed-out-home-${scheme}.png`) })
      await home.getByRole('button', { name: 'Use a code instead' }).click()
      const code = await home.getByText(/^[A-Z]{4}-[A-Z]{4}$/u).innerText({ timeout: 15_000 }).catch(() => '')
      await page.screenshot({ path: join(SHOTS, `web-sign-in-code-${scheme}.png`) })
      await fetch(`${mockRoot}/__mock/device`, { method: 'POST', body: JSON.stringify({ user_code: code, decision: 'approve' }) })
      const deviceIn = await home.waitFor({ state: 'detached', timeout: 30_000 }).then(() => true, () => false)
      check('Use a code instead signs in with a device code', code !== '' && deviceIn && storedKey()?.startsWith('zbt_signin_') === true)
      // Add an API key: a pasted key has no profile but still shows usage.
      await launcher.click()
      await page.getByRole('menuitem', { name: 'Sign out' }).click()
      await account.waitFor({ timeout: 15_000 })
      await account.getByRole('button', { name: 'Add an API key' }).click()
      await account.getByRole('textbox', { name: 'API key' }).fill('zbt_not_a_key')
      await account.getByRole('button', { name: 'Save key' }).click()
      const refused = await account.getByRole('alert').innerText({ timeout: 10_000 }).catch(() => '')
      await account.getByRole('textbox', { name: 'API key' }).fill(KEY)
      await account.getByRole('button', { name: 'Save key' }).click()
      const pasted = page.locator('[data-zerobounds-account-page="api-key"]')
      const pastedShown = await pasted.waitFor({ timeout: 15_000 }).then(() => true, () => false)
      await page.waitForFunction(() => /Signed in with an API key/u.test(document.querySelector('[data-zerobounds-account-page]')?.textContent ?? ''), null, { timeout: 15_000 }).catch(() => {})
      const pastedText = pastedShown ? await pasted.innerText() : ''
      check('Add an API key checks the key, then shows usage without a profile',
        /didn't work/u.test(refused) && storedKey() === KEY && pastedText.includes('Signed in with an API key. Sign in with Zerobounds to see your profile.') && pastedText.includes('Weekly'),
        `${refused} | ${pastedText.replaceAll('\n', ' | ').slice(0, 200)}`)
      await page.screenshot({ path: join(SHOTS, `web-account-pasted-key-${scheme}.png`) })
      await closeSettings()
    }
    // Memory: notes saved, found and read in a new session, and managed in Settings > Memory.
    await notesSmoke({ page, scheme, home, work, check })
    // Site announcements: the banner, link filtering, and dismissal.
    await announcementsSmoke({ page, scheme, mockRoot, check })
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
