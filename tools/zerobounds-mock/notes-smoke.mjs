/**
 * Memory checks for web-smoke.mjs, in the running Web UI against the mock: a
 * session saves a note (the chat shows "Saved a note: <title>"), a new session
 * finds it in its memory index and reads it, `/notes` lists it, and
 * Settings > Memory lists, edits, deletes and creates notes, refuses a secret,
 * and its two switches change what the agent may do (approval, no index).
 * Screenshots go to $ZB_NOTES_SHOTS (default /tmp/zb-notes-shots).
 */
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const SHOTS = process.env.ZB_NOTES_SHOTS ?? '/tmp/zb-notes-shots'

/**
 * Run the memory checks on one page.
 * @param {object} options
 * @param {import('playwright-core').Page} options.page - the signed-in Web UI with a session open in `work`.
 * @param {'light' | 'dark'} options.scheme - color scheme, for screenshot names.
 * @param {string} options.home - the Host's DSH_HOME.
 * @param {string} options.work - the workspace folder the smoke opened.
 * @param {(name: string, ok: boolean, detail?: string) => void} options.check - records one result.
 */
export async function notesSmoke({ page, scheme, home, work, check }) {
  mkdirSync(SHOTS, { recursive: true })
  // A loopback-only sandbox makes Chromium report itself offline, which pauses the Host connection that
  // carries approval requests; the Host is on this machine, so report the network as up.
  await page.evaluate(() => {
    Object.defineProperty(Navigator.prototype, 'onLine', { configurable: true, get: () => true })
    window.dispatchEvent(new Event('online'))
  })
  // Back online, the first-run preview notice opens (once the Host connection settles); close it whenever it shows.
  const dismissNotice = async () => {
    const button = page.getByRole('button', { name: 'Continue', exact: true }).first()
    if (!(await button.isVisible().catch(() => false))) return
    // While it animates in, a plain click can wait on a moving target.
    await button.click({ timeout: 3000 }).catch(() => button.click({ force: true, timeout: 3000 })).catch(() => {})
    await page.waitForTimeout(300)
  }
  await page.waitForTimeout(2000)
  await dismissNotice()
  const shot = name => page.screenshot({ path: join(SHOTS, `${name}-${scheme}.png`) })
  const step = async (name, run) => {
    try {
      await dismissNotice()
      const outcome = await run()
      check(`${name} (${scheme})`, outcome !== false, typeof outcome === 'string' ? outcome : '')
    } catch (error) {
      await shot(`failure-${name.replace(/\W+/gu, '-').slice(0, 40)}`).catch(() => {})
      const lines = String(error).split('\n')
      check(`${name} (${scheme})`, false, [lines[0], lines.find(line => line.includes('waiting for'))].filter(Boolean).join(' '))
    }
  }
  // Earlier sessions keep their (hidden) composers mounted; type into the one on screen.
  const editor = () => page.locator('[data-composer-input][contenteditable="true"] >> visible=true').first()
  const send = async (text) => {
    await dismissNotice()
    await editor().waitFor({ timeout: 30_000 })
    // Focus rather than click: a usage toast can sit over the composer.
    for (let attempt = 0; attempt < 6; attempt++) {
      try {
        if (attempt % 2 === 0) await editor().focus({ timeout: 5000 })
        else await editor().click({ timeout: 5000 })
        await page.keyboard.press('ControlOrMeta+A')
        await page.keyboard.press('Backspace')
        await page.keyboard.insertText(text)
        if ((await editor().innerText({ timeout: 5000 })).includes(text.slice(0, 20))) break
      } catch (_remounted) {
        // The composer can remount while a new session settles; try again.
      }
      await page.waitForTimeout(1000)
    }
    await page.keyboard.press('Enter')
  }
  const toolRow = async (tool, text) => {
    const row = page.locator(`[data-note-row][data-tool="${tool}"]`).filter({ hasText: text }).last()
    // Tool steps sit in the turn's "Completed in …" group, inside its "Used memory notes" step group.
    if (!(await row.isVisible())) { await page.getByText(/^Completed in /u).last().click({ timeout: 30_000 }); await page.waitForTimeout(600) }
    if (!(await row.isVisible())) await page.getByText('Used memory notes', { exact: true }).last().click({ timeout: 30_000 })
    await row.waitFor({ timeout: 30_000 })
    return row
  }
  const sendCommand = async (text, done) => {
    await send(text)
    // A slash-command menu may take the first Enter to accept the completion.
    for (let i = 0; i < 20 && !(await done()); i++) {
      if (i === 4) await page.keyboard.press('Enter')
      await page.waitForTimeout(500)
    }
    return done()
  }
  const noteFiles = () => {
    const root = join(home, 'memory')
    const files = []
    const walk = (dir) => { for (const entry of existsSync(dir) ? readdirSync(dir, { withFileTypes: true }) : []) entry.isDirectory() ? walk(join(dir, entry.name)) : files.push(join(dir, entry.name)) }
    walk(root)
    return files.filter(file => file.endsWith('.md'))
  }
  const fileOf = id => noteFiles().find(file => file.endsWith(`/${id}.md`))
  const openMemory = async () => {
    await dismissNotice()
    await page.locator('[data-zerobounds-launcher]').click()
    await page.getByRole('menuitem', { name: 'Settings' }).click()
    await page.getByRole('dialog').getByRole('button', { name: 'Memory', exact: true }).click()
    const memoryPage = page.locator('[data-memory-page]')
    await memoryPage.waitFor({ timeout: 15_000 })
    return memoryPage
  }
  const closeSettings = async () => { await page.keyboard.press('Escape'); await page.waitForTimeout(300) }
  const newSession = async () => {
    await page.getByRole('button', { name: /New session/iu }).first().click()
    await page.waitForTimeout(2500)
    await dismissNotice()
  }
  const setSwitch = async (memoryPage, name, on) => {
    const toggle = memoryPage.getByRole('switch', { name, exact: true })
    if ((await toggle.getAttribute('aria-checked')) !== String(on)) await toggle.click()
    await page.waitForFunction(([label, value]) => document.querySelector(`[role="switch"][aria-label="${label}"]`)?.getAttribute('aria-checked') === value, [name, String(on)], { timeout: 15_000 })
  }

  if (scheme === 'light') {
    const title = 'Run tests with make check'
    await step('the agent saves a note and the chat shows "Saved a note: <title>"', async () => {
      await send(`MOCK_TOOL:note_write:{"title":"${title}","body":"Use make check before pushing: it runs lint and the unit tests. make test alone skips lint.","tags":["testing"],"scope":"project"}`)
      await page.getByText(`Saved project note "${title}"`, { exact: false }).first().waitFor({ timeout: 60_000 })
      const row = await toolRow('note_write', `Saved a note: ${title}`)
      await row.getByText(`Saved a note: ${title}`).click()
      await row.locator('[data-note-row-details]').getByText('make check before pushing', { exact: false }).waitFor({ timeout: 10_000 })
      await row.scrollIntoViewIfNeeded()
      await shot('chat-note-saved')
      const file = fileOf('run-tests-with-make-check')
      return file !== undefined && file.includes('/memory/projects/') && readFileSync(file, 'utf8').includes(`title: ${title}`) ? true : `files: ${noteFiles().join(', ')}`
    })
    await step('a new session sees the note in its memory index and reads it', async () => {
      await newSession()
      await send('MOCK_MEMORY_INDEX what do you remember?')
      await page.getByText('Memory index lists: run-tests-with-make-check').first().waitFor({ timeout: 60_000 })
      await send('MOCK_TOOL:note_read:{"id":"run-tests-with-make-check"}')
      await page.getByText(/The tool returned \d+ characters of output\. Note run-tests-with-make-check \(project\)\. Reference data/u).first().waitFor({ timeout: 60_000 })
      await toolRow('note_read', `Read a note: ${title}`)
      await shot('chat-note-read')
    })
    await step('/notes lists the notes', async () => {
      const listed = await sendCommand('/notes', () => page.evaluate(() => /This project, .* \(1\):/u.test(document.body.textContent ?? '')))
      if (listed) await shot('chat-notes-command')
      return listed
    })
    await step('Settings > Memory lists the note with both switches on', async () => {
      const memoryPage = await openMemory()
      await memoryPage.locator('[data-memory-note="run-tests-with-make-check"]').waitFor({ timeout: 15_000 })
      const switches = await memoryPage.getByRole('switch').evaluateAll(nodes => nodes.map(node => node.getAttribute('aria-checked')))
      await shot('settings-memory')
      return switches.join(',') === 'true,true' ? true : switches.join(',')
    })
    await step('a note opens, and an edit is saved to its file', async () => {
      const memoryPage = page.locator('[data-memory-page]')
      await memoryPage.locator('[data-memory-note="run-tests-with-make-check"]').click()
      await page.locator('[data-memory-view]').getByText('make check before pushing', { exact: false }).waitFor({ timeout: 10_000 })
      await shot('note-view')
      await page.locator('[data-memory-edit]').click()
      await page.locator('[data-memory-title]').fill(`${title} (CI runs it too)`)
      await page.locator('[data-memory-body]').fill('Use make check before pushing; CI runs the same target.')
      await shot('note-edit')
      await page.locator('[data-memory-save]').click()
      await page.locator('[data-memory-view]').getByText('CI runs the same target', { exact: false }).waitFor({ timeout: 10_000 })
      const text = readFileSync(fileOf('run-tests-with-make-check') ?? '', 'utf8')
      return text.includes('title: Run tests with make check (CI runs it too)') && text.includes('CI runs the same target') ? true : text
    })
    await step('a note is deleted after confirming', async () => {
      await page.locator('[data-memory-delete]').click()
      await page.getByRole('dialog', { name: 'Delete this note?' }).waitFor({ timeout: 5000 })
      await shot('note-delete-confirm')
      await page.locator('[data-memory-confirm-delete]').click()
      await page.locator('[data-memory-note="run-tests-with-make-check"]').waitFor({ state: 'detached', timeout: 10_000 })
      return fileOf('run-tests-with-make-check') === undefined
    })
    await step('a personal note is created by hand', async () => {
      await page.locator('[data-memory-new]').click()
      await page.locator('[data-memory-title]').fill('Prefers tabs')
      await page.locator('[data-memory-body]').fill('Indent code with tabs, not spaces.')
      await page.locator('[data-memory-tags]').fill('style')
      await page.locator('[data-memory-save]').click()
      await page.locator('[data-memory-view]').waitFor({ timeout: 10_000 })
      await page.keyboard.press('Escape')
      await page.locator('[data-memory-group="personal"] [data-memory-note="prefers-tabs"]').waitFor({ timeout: 10_000 })
      await shot('settings-memory-personal')
      const file = fileOf('prefers-tabs')
      return file?.includes('/memory/personal/') === true && readFileSync(file, 'utf8').includes('  - style')
    })
    await step('a note with a secret is refused', async () => {
      await page.locator('[data-memory-new]').click()
      await page.locator('[data-memory-title]').fill('My key')
      await page.locator('[data-memory-body]').fill('ZEROBOUNDS_API_KEY=zbt_live_0123456789abcdefghij')
      await page.locator('[data-memory-save]').click()
      const error = await page.locator('[data-memory-error]').innerText({ timeout: 10_000 })
      await shot('note-secret-refused')
      await page.getByRole('button', { name: 'Cancel' }).click()
      return /looks like a secret/u.test(error) && !error.includes('zbt_live') && fileOf('my-key') === undefined ? true : error
    })
    await step('with saving without asking off, a note save waits for approval', async () => {
      await setSwitch(page.locator('[data-memory-page]'), 'Let the agent save notes without asking', false)
      await closeSettings()
      await send('MOCK_TOOL:note_write:{"title":"Approved note","body":"Saved after the user allowed it.","scope":"personal"}')
      const allow = page.getByRole('button', { name: /^Allow( once)?$/u }).first()
      await allow.waitFor({ timeout: 60_000 })
      await shot('note-approval')
      const before = fileOf('approved-note') === undefined
      await allow.click()
      await page.getByText('Saved personal note "Approved note"', { exact: false }).first().waitFor({ timeout: 60_000 })
      await toolRow('note_write', 'Saved a note: Approved note')
      return before && fileOf('approved-note') !== undefined
    })
    await step('with memory off, a new session gets no memory index', async () => {
      let memoryPage = await openMemory()
      await setSwitch(memoryPage, 'Let the agent save notes without asking', true)
      await setSwitch(memoryPage, 'Memory', false)
      await shot('settings-memory-off')
      await closeSettings()
      await newSession()
      await send('MOCK_MEMORY_INDEX anything?')
      await page.getByText('Memory index: none').first().waitFor({ timeout: 60_000 })
      memoryPage = await openMemory()
      await setSwitch(memoryPage, 'Memory', true)
      await closeSettings()
    })
  } else {
    await step('the Memory page and a note render in the dark scheme', async () => {
      if (await page.getByText('Choose a workspace to start').isVisible()) {
        await page.getByRole('button', { name: 'Choose workspace', exact: true }).click()
        const picker = page.getByRole('dialog', { name: 'Select Workspace Directory' })
        await picker.getByRole('button', { name: 'Edit path', exact: true }).click()
        await picker.getByRole('textbox', { name: 'Edit path' }).fill(work)
        await page.keyboard.press('Enter')
        await picker.getByRole('button', { name: 'Open', exact: true }).click()
        await picker.waitFor({ state: 'hidden' })
      }
      await send('MOCK_TOOL:note_write:{"title":"Dark mode check","body":"The Notes page **follows** the color scheme.","tags":["ui"],"scope":"personal"}')
      await page.getByText('Saved personal note "Dark mode check"', { exact: false }).first().waitFor({ timeout: 60_000 })
      const row = await toolRow('note_write', 'Saved a note: Dark mode check')
      await row.getByText('Saved a note: Dark mode check').click()
      await row.locator('[data-note-row-details]').waitFor({ timeout: 10_000 })
      await shot('chat-note-saved')
      const memoryPage = await openMemory()
      await memoryPage.locator('[data-memory-note="dark-mode-check"]').waitFor({ timeout: 15_000 })
      await shot('settings-memory')
      await memoryPage.locator('[data-memory-note="dark-mode-check"]').click()
      await page.locator('[data-memory-view]').waitFor({ timeout: 10_000 })
      await shot('note-view')
      await page.locator('[data-memory-edit]').click()
      await shot('note-edit')
      await page.getByRole('button', { name: 'Cancel' }).click()
      await closeSettings()
      await closeSettings()
    })
  }
}
