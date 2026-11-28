#!/usr/bin/env node
/**
 * Screenshot tour of `zb web` against the local Zerobounds mock, for design
 * review: every main screen, light and dark, plus a phone-width pass. Nothing
 * here asserts; failures to reach a screen are logged and the tour goes on.
 *
 *   node tools/zerobounds-mock/ux-shots.mjs --out /tmp/zb-ux-pass/after [--only light|dark]
 *
 * Needs a built tree and a Playwright Chromium in ~/.cache/ms-playwright.
 * Uses throwaway homes; the only network peers are the mock and the local web host.
 */
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const ROOT = new URL('../../', import.meta.url).pathname
const args = process.argv.slice(2)
const flag = (name, fallback) => (args.includes(`--${name}`) ? args[args.indexOf(`--${name}`) + 1] : fallback)
const OUT = flag('out', '/tmp/zb-ux-pass/shots')
const ONLY = flag('only', undefined)
mkdirSync(OUT, { recursive: true })
const pnpmDir = join(ROOT, 'node_modules/.pnpm')
const core = readdirSync(pnpmDir).filter(name => name.startsWith('playwright-core@')).sort().at(-1)
const { chromium } = createRequire(join(pnpmDir, core, 'node_modules/playwright-core/package.json'))('playwright-core')

const temps = []
const temp = (prefix) => { const dir = mkdtempSync(join(tmpdir(), prefix)); temps.push(dir); return dir }
const mock = spawn(process.execPath, [join(ROOT, 'tools/zerobounds-mock/server.mjs'), '--port', '0', '--key', 'zbt_ux_pasted'], { stdio: ['ignore', 'pipe', 'inherit'] })
const base = await new Promise(resolve => mock.stdout.on('data', d => { const m = /listening on (\S+)/u.exec(String(d)); if (m) resolve(m[1]) }))
const mockRoot = base.replace('/api/v1', '')

/** Start `zb web` with its own homes; `key` is stored as `zb login` stores it. */
async function startWeb(key) {
  const home = temp('zb-ux-home-')
  const work = temp('zb-ux-work-')
  const fakeHome = temp('zb-ux-oshome-')
  mkdirSync(join(fakeHome, '.config'), { recursive: true })
  mkdirSync(join(fakeHome, 'Documents'))
  writeFileSync(join(fakeHome, '.config/user-dirs.dirs'), 'XDG_DOCUMENTS_DIR="$HOME/Documents"\n')
  writeFileSync(join(work, 'README.md'), '# Demo project\n\nA small project for the screenshot tour.\n')
  if (key !== undefined) writeFileSync(join(home, '.credentials.yaml'), `version: 1\nrefs:\n  ZEROBOUNDS_API_KEY_ORIGIN: ${new URL(base).origin}\n  ZEROBOUNDS_API_KEY: ${key}\n`, { mode: 0o600 })
  const env = { ...process.env, HOME: fakeHome, XDG_CONFIG_HOME: join(fakeHome, '.config'), DSH_HOME: home, ZEROBOUNDS_BASE_URL: base }
  delete env.ZEROBOUNDS_API_KEY
  const web = spawn(process.execPath, [join(ROOT, 'apps/cli/lib/bin.js'), 'web', '--patch', join(ROOT, 'apps/web/tests/pin-browse-picker.overlay.yml'), '--no-open', '--port', '0'], {
    cwd: work, stdio: ['ignore', 'pipe', 'pipe'], env,
  })
  let err = ''
  web.stderr.on('data', d => { err += d })
  const url = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { web.kill(); reject(new Error(`web did not start: ${err}`)) }, 90_000)
    web.stdout.on('data', d => { const m = /(http:\/\/127\.0\.0\.1:\d+\/\?token=\S+)/u.exec(String(d)); if (m) { clearTimeout(timer); resolve(m[1]) } })
  })
  return { web, url, work, home }
}

const signedInKey = (await (await fetch(`${mockRoot}/__mock/issue-key`, { method: 'POST', body: '{"client_name":"marinas-laptop"}' })).json()).api_key
const signedIn = await startWeb(signedInKey)
const signedOut = await startWeb(undefined)
const browser = await chromium.launch()
const step = async (name, fn) => {
  try { await fn() } catch (error) { console.log(`skip  ${name}: ${String(error).split('\n')[0]}`) }
}

async function tour(scheme, width, height, suffix) {
  const page = await browser.newPage({ colorScheme: scheme, viewport: { width, height } })
  const shot = async (name) => {
    await page.waitForTimeout(350)
    const file = join(OUT, `${name}-${scheme}${suffix}.png`)
    await page.screenshot({ path: file })
    console.log(`shot  ${file}`)
  }
  const escape = async () => { await page.keyboard.press('Escape'); await page.waitForTimeout(200) }
  await page.goto(signedIn.url)
  await page.getByRole('button', { name: 'Continue' }).click({ timeout: 15_000 }).catch(() => {})
  await page.waitForTimeout(1500)
  await shot('01-home')
  const editor = page.locator('[data-composer-input][contenteditable="true"]').first()
  const ready = await editor.isVisible().catch(() => false)
  if (!ready) {
    await step('workspace picker', async () => {
      await page.getByRole('button', { name: 'Choose workspace', exact: true }).click({ timeout: 20_000 })
      const picker = page.getByRole('dialog', { name: 'Select Workspace Directory' })
      await picker.waitFor({ timeout: 20_000 })
      await shot('02-dialog-workspace')
      await picker.getByRole('button', { name: 'Edit path', exact: true }).click()
      await picker.getByRole('textbox', { name: 'Edit path' }).fill(signedIn.work)
      await page.keyboard.press('Enter')
      await picker.getByRole('button', { name: 'Open', exact: true }).click()
      await picker.waitFor({ state: 'hidden' })
    })
  }
  await step('empty session', async () => { await editor.waitFor({ timeout: 30_000 }); await shot('03-new-session') })
  const send = async (text, waitFor) => {
    await editor.click()
    await page.keyboard.type(text)
    await page.keyboard.press('Enter')
    await page.getByText(waitFor).first().waitFor({ timeout: 45_000 })
  }
  if (scheme === 'light' && suffix === '') {
    await step('chat', async () => { await send('Say hello', 'Mock reply to: Say hello') })
    await step('tool', async () => { await send('MOCK_TOOL:read:{"file_path":"README.md"}', /The tool returned/u) })
    await step('error', async () => {
      await editor.click(); await page.keyboard.type('MOCK_QUOTA'); await page.keyboard.press('Enter')
      await page.waitForTimeout(4000)
    })
  } else {
    await step('open session', async () => { await page.getByText('Say hello', { exact: true }).first().click({ timeout: 10_000 }) })
    await page.waitForTimeout(1500)
  }
  await shot('04-chat')
  await step('scroll top', async () => { await page.mouse.wheel(0, -4000); await shot('05-chat-top') })
  await step('model picker', async () => {
    await page.getByRole('button', { name: /calamari|Latest/u }).first().click({ timeout: 5000 })
    await shot('06-model-picker'); await escape()
  })
  await step('permission menu', async () => {
    await page.getByRole('button', { name: /Workspace Write|Read Only|Full Access/u }).first().click({ timeout: 5000 })
    await shot('07-permission-menu'); await escape()
  })
  await step('more menu', async () => {
    await page.getByRole('button', { name: 'More', exact: true }).first().click({ timeout: 5000 })
    await shot('08-sidebar-more'); await escape()
  })
  await step('session menu', async () => {
    await page.getByRole('button', { name: /More actions|Session actions|More/u }).last().click({ timeout: 5000 })
    await shot('09-session-menu'); await escape()
  })
  await step('account launcher', async () => {
    const launcher = page.locator('[data-zerobounds-launcher]')
    if (await launcher.count() === 0) return
    await launcher.first().click({ timeout: 5000 })
    await shot('10-account-menu'); await escape()
  })
  await step('settings', async () => {
    const opener = page.locator('[data-zerobounds-launcher]')
    if (await opener.count() > 0) {
      await opener.first().click()
      await page.getByRole('menuitem', { name: 'Settings' }).click({ timeout: 5000 })
    } else {
      await page.getByRole('button', { name: 'Settings', exact: true }).click({ timeout: 5000 })
    }
    const dialog = page.getByRole('dialog').last()
    await dialog.waitFor({ timeout: 10_000 })
    await shot('11-settings-general')
    for (const [label, name] of [['Account', '12-settings-account'], ['Models', '13-settings-models'], ['Plugins', '14-settings-plugins'], ['Agent presets', '15-settings-presets']]) {
      await step(name, async () => {
        await dialog.getByRole('button', { name: label, exact: true }).click({ timeout: 3000 })
        await shot(name)
      })
    }
    await step('use reset dialog', async () => {
      await page.getByRole('button', { name: 'Account', exact: true }).click({ timeout: 3000 })
      await page.getByRole('button', { name: 'Use a reset' }).click({ timeout: 5000 })
      await page.getByRole('dialog', { name: 'Use a reset?' }).waitFor({ timeout: 5000 })
      await page.waitForTimeout(400)
      await shot('16-dialog-use-reset')
      await page.getByRole('button', { name: 'Cancel', exact: true }).click()
    })
    await escape()
  })
  await step('plugins page', async () => {
    await page.getByRole('button', { name: 'Plugins', exact: true }).first().click({ timeout: 5000 })
    await page.waitForTimeout(2500)
    await shot('17-plugins')
    await escape()
  })
  await page.close()

  // Signed out: no key stored.
  const out = await browser.newPage({ colorScheme: scheme, viewport: { width, height } })
  await out.goto(signedOut.url)
  await out.getByRole('button', { name: 'Continue' }).click({ timeout: 15_000 }).catch(() => {})
  await out.waitForTimeout(2500)
  const outShot = async (name) => { await out.waitForTimeout(350); const file = join(OUT, `${name}-${scheme}${suffix}.png`); await out.screenshot({ path: file }); console.log(`shot  ${file}`) }
  await outShot('20-signed-out')
  await step('device code', async () => {
    await out.getByRole('button', { name: 'Use a code instead' }).first().click({ timeout: 4000 })
    await out.getByText(/[A-Z]{4}-[A-Z]{4}/u).first().waitFor({ timeout: 10_000 })
    await outShot('21-signed-out-code')
    await out.getByRole('button', { name: 'Cancel' }).first().click({ timeout: 4000 })
  })
  await step('pasted key form', async () => {
    await out.getByRole('button', { name: 'Add an API key' }).first().click({ timeout: 4000 })
    await outShot('22-signed-out-key')
  })
  await out.close()
}

try {
  for (const scheme of ['light', 'dark']) {
    if (ONLY !== undefined && ONLY !== scheme) continue
    await tour(scheme, 1280, 820, '')
  }
  if (ONLY === undefined || ONLY === 'light') await tour('light', 390, 844, '-phone')
} finally {
  await browser.close()
  for (const instance of [signedIn, signedOut]) instance.web.kill('SIGINT')
  mock.kill()
  await new Promise(resolve => setTimeout(resolve, 1500))
  for (const dir of temps) rmSync(dir, { recursive: true, force: true })
}
console.log(`screenshots in ${OUT}`)
