// @vitest-environment jsdom
/** The site announcement banner and its dismissals. */
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ZeroboundsAnnouncement } from '@deepseek-ai/dsh-zerobounds/types'
import { AnnouncementBanner } from '../src/client/AnnouncementBanner.tsx'
import { AnnouncementsController, bannerLink, DISMISSED_KEY, readDismissed, type DismissalStorage } from '../src/client/announcements.ts'

afterEach(cleanup)

const WARNING: ZeroboundsAnnouncement = { id: 1, tone: 'warning', message: 'Maintenance tonight.', link: { url: 'https://status.example.org/', label: 'Status' } }
const INFO: ZeroboundsAnnouncement = { id: 2, tone: 'info', message: 'New model.', link: null }

function memoryStorage(initial: Record<string, string> = {}): DismissalStorage & { data: Record<string, string> } {
  const data = { ...initial }
  return { data, getItem: key => data[key] ?? null, setItem: (key, value) => { data[key] = value } }
}
const remoteOf = (list: ZeroboundsAnnouncement[]) => ({ list: vi.fn(() => Promise.resolve({ ok: true as const, value: list })) })

describe('banner links', () => {
  it.each([
    ['https://status.example.org/x', 'https://status.example.org/x'],
    ['http://status.example.org/x', null],
    ['javascript:alert(1)', null],
    ['data:text/html,x', null],
    ['mailto:a@example.org', null],
    ['https://u:p@example.org/', null],
    ['not a url', null],
  ])('%s → %s', (url, expected) => { expect(bannerLink(url)).toBe(expected) })
})

describe('AnnouncementsController', () => {
  it('keeps a dismissed info dismissed across restarts and brings a dismissed warning back', async () => {
    const storage = memoryStorage()
    const first = new AnnouncementsController(remoteOf([WARNING, INFO]), storage)
    await first.refresh()
    expect(first.visible.getSnapshot().map(entry => entry.id)).toEqual([1, 2])
    first.dismiss(INFO)
    first.dismiss(WARNING)
    expect(first.visible.getSnapshot()).toEqual([])
    expect(JSON.parse(storage.data[DISMISSED_KEY] ?? '[]')).toEqual([2])

    const restarted = new AnnouncementsController(remoteOf([WARNING, INFO]), storage)
    await restarted.refresh()
    expect(restarted.visible.getSnapshot().map(entry => entry.id)).toEqual([1])
    // A changed message comes with a new id and shows again.
    const changed = new AnnouncementsController(remoteOf([{ ...INFO, id: 3, message: 'Newer model.' }]), storage)
    await changed.refresh()
    expect(changed.visible.getSnapshot().map(entry => entry.id)).toEqual([3])
  })

  it('reads at most once a minute on focus and survives a broken store', async () => {
    let now = 1_000_000
    const remote = remoteOf([INFO])
    const controller = new AnnouncementsController(remote, null, () => now)
    await controller.refresh()
    await controller.refresh(true)
    expect(remote.list).toHaveBeenCalledTimes(1)
    now += 61_000
    await controller.refresh(true)
    expect(remote.list).toHaveBeenCalledTimes(2)
    expect(readDismissed(memoryStorage({ [DISMISSED_KEY]: '{not json' }))).toEqual([])
    expect(readDismissed(memoryStorage({ [DISMISSED_KEY]: '[1,"x",2.5,3]' }))).toEqual([1, 3])
    const throwing: DismissalStorage = { getItem: () => null, setItem: () => { throw new Error('quota') } }
    const fragile = new AnnouncementsController(remoteOf([INFO]), throwing)
    await fragile.refresh()
    fragile.dismiss(INFO)
    expect(fragile.visible.getSnapshot()).toEqual([])
  })
})

describe('AnnouncementBanner', () => {
  it('shows the warning with its link, opens it externally, and dismisses', async () => {
    const controller = new AnnouncementsController(remoteOf([WARNING, INFO]), memoryStorage())
    await controller.refresh()
    const openLink = vi.fn()
    const useZbAnnouncements = <T,>(select: (value: readonly ZeroboundsAnnouncement[]) => T): T => select(controller.visible.getSnapshot())
    const view = render(<AnnouncementBanner announcements={controller} useZbAnnouncements={useZbAnnouncements} openLink={openLink} />)
    const warning = view.getByRole('region', { name: 'Warning' })
    expect(warning.textContent).toContain('Maintenance tonight.')
    expect(warning.getAttribute('data-tone')).toBe('warning')
    const link = view.getByRole('link', { name: /Status/u })
    expect(link.getAttribute('href')).toBe('https://status.example.org/')
    fireEvent.click(link)
    expect(openLink).toHaveBeenCalledWith('https://status.example.org/')
    expect(view.getByRole('region', { name: 'Announcement' }).querySelector('a')).toBeNull()
    act(() => { fireEvent.click(view.getByRole('button', { name: 'Dismiss warning' })) })
    expect(controller.visible.getSnapshot().map(entry => entry.id)).toEqual([2])
  })

  it('never renders a link that is not https, whatever the Host sent', async () => {
    const controller = new AnnouncementsController(remoteOf([{ ...WARNING, link: { url: 'javascript:alert(1)', label: 'x' } }]), null)
    await controller.refresh()
    const useZbAnnouncements = <T,>(select: (value: readonly ZeroboundsAnnouncement[]) => T): T => select(controller.visible.getSnapshot())
    const view = render(<AnnouncementBanner announcements={controller} useZbAnnouncements={useZbAnnouncements} openLink={() => {}} />)
    expect(view.container.querySelector('a')).toBeNull()
  })
})
