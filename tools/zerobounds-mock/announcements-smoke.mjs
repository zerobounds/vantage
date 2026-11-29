/**
 * Site announcement checks for web-smoke.mjs: the mock lists a warning (with
 * terminal escapes in its text) and an info whose link is `javascript:`; the
 * banner shows both, warning first, with the escapes stripped, the https link
 * labelled and the unsafe link dropped. A dismissed info stays dismissed after
 * a reload; a dismissed warning comes back. Screenshots go to $ZB_NOTES_SHOTS
 * (default /tmp/zb-notes-shots).
 */
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'

const SHOTS = process.env.ZB_NOTES_SHOTS ?? '/tmp/zb-notes-shots'

/** What the mock serves while the checks run. */
export const ANNOUNCEMENTS = [
  { id: 501, tone: 'warning', message: 'Scheduled maintenance tonight at 22:00 UTC.\u001b[31m Chats may pause for a few minutes.\u0007', link: { url: 'https://status.example.org/maintenance', label: 'Status' } },
  { id: 502, tone: 'info', message: 'Calamari Quiet Acorn is now available to everyone.', link: { url: 'javascript:alert(1)', label: 'Try it' } },
]

/**
 * Run the banner checks on one page.
 * @param {object} options
 * @param {import('playwright-core').Page} options.page - the Web UI.
 * @param {'light' | 'dark'} options.scheme - color scheme, for screenshot names.
 * @param {string} options.mockRoot - the mock's origin.
 * @param {(name: string, ok: boolean, detail?: string) => void} options.check - records one result.
 */
export async function announcementsSmoke({ page, scheme, mockRoot, check }) {
  mkdirSync(SHOTS, { recursive: true })
  await fetch(`${mockRoot}/__mock/state`, { method: 'POST', body: JSON.stringify({ announcements: ANNOUNCEMENTS }) })
  await page.getByRole('button', { name: 'Continue' }).click({ timeout: 3000 }).catch(() => {})
  const banner = page.locator('[data-zerobounds-announcement]')
  const shown = async () => {
    // Focus re-reads at most once a minute; the Host re-reads when its copy is over a minute old.
    for (let i = 0; i < 40 && (await banner.count()) < 2; i++) {
      await page.evaluate(() => window.dispatchEvent(new Event('focus')))
      await page.waitForTimeout(1500)
    }
    return banner.count()
  }
  try {
    const count = await shown()
    const ids = await banner.evaluateAll(nodes => nodes.map(node => `${node.getAttribute('data-tone')}:${node.getAttribute('data-zerobounds-announcement')}`))
    const warning = page.locator('[data-zerobounds-announcement="501"]')
    const text = count > 0 ? await warning.innerText() : ''
    const link = warning.getByRole('link')
    const href = await link.getAttribute('href').catch(() => null)
    const infoLinks = await page.locator('[data-zerobounds-announcement="502"] a').count()
    await page.screenshot({ path: join(SHOTS, `announcements-${scheme}.png`) })
    await page.locator('[data-zerobounds-announcement]').first().screenshot({ path: join(SHOTS, `announcement-warning-${scheme}.png`) }).catch(() => {})
    check(`banner shows the warning first, then the info (${scheme})`, ids.join(',') === 'warning:501,info:502', ids.join(','))
    check(`banner text has no control characters and the https link is labelled (${scheme})`,
      text.includes('Scheduled maintenance tonight at 22:00 UTC. Chats may pause for a few minutes.') && !/[\u0000-\u001f\u007f]/u.test(text.replaceAll('\n', ' '))
        && text.includes('Status') && href === 'https://status.example.org/maintenance' && await link.getAttribute('target') === '_blank',
      `${JSON.stringify(text)} ${href}`)
    check(`a javascript: link is not shown (${scheme})`, infoLinks === 0 && await page.locator('a[href^="javascript:"]').count() === 0)
    if (scheme === 'light') try {
      await page.getByRole('button', { name: 'Dismiss announcement' }).click()
      await page.getByRole('button', { name: 'Dismiss warning' }).click()
      const gone = await banner.count() === 0
      await page.reload()
      await page.getByRole('region', { name: 'Warning' }).waitFor({ timeout: 30_000 }).catch(() => {})
      await page.waitForTimeout(1500)
      const after = await banner.evaluateAll(nodes => nodes.map(node => node.getAttribute('data-zerobounds-announcement')))
      check('dismissing hides both; after a restart the warning is back and the info stays dismissed', gone && after.join(',') === '501', after.join(','))
    } catch (error) {
      await page.screenshot({ path: join(SHOTS, 'failure-announcement-dismissal.png') }).catch(() => {})
      check('dismissing hides both; after a restart the warning is back and the info stays dismissed', false, String(error).split('\n')[0])
    }
  } finally {
    await fetch(`${mockRoot}/__mock/state`, { method: 'POST', body: JSON.stringify({ announcements: scheme === 'light' ? ANNOUNCEMENTS : [] }) })
  }
}
