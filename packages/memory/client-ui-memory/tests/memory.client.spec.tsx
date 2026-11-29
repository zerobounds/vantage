// @vitest-environment jsdom
/** Settings > Memory and the note tool rows. */
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { createElement } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { MemoryOverview, MemoryWriteRequest, NoteView } from '@deepseek-ai/dsh-memory/types'
import { PartialArguments } from '@deepseek-ai/dsh-util-values'
import { MemoryController, type MemoryRemote } from '../src/client/controller.ts'
import { en, type MemoryLocaleKey } from '../src/client/locales.ts'
import { MemorySection, type MemorySettingsSnapshot } from '../src/client/MemorySection.tsx'
import { NoteToolRow } from '../src/client/NoteToolRow.tsx'

afterEach(cleanup)

const t = (key: MemoryLocaleKey, values: Record<string, string | number> = {}): string =>
  en[key].replace(/\{(\w+)\}/gu, (_, name: string) => String(values[name] ?? ''))
const hook = <V,>(value: V) => <T,>(select: (v: V) => T): T => select(value)
const ok = <T,>(value: T) => Promise.resolve({ ok: true as const, value })

const NOTE: NoteView = {
  id: 'uses-fish-shell', scope: 'personal', projectId: null, title: 'Uses fish shell', summary: 'Write commands for fish.',
  tags: ['shell'], created: '2026-11-01T00:00:00.000Z', updated: new Date().toISOString(), bytes: 120, body: 'Write commands for **fish**.',
}
const PROJECT_NOTE: NoteView = { ...NOTE, id: 'ci', scope: 'project', projectId: 'app-0123456789ab', title: 'CI is GitHub Actions', summary: 'Lint is required.', tags: [] }
function overview(over: Partial<MemoryOverview> = {}): MemoryOverview {
  return {
    enabled: true, autoSave: true, location: '~/.zerobounds/memory', maxNoteBytes: 8192, maxNotesPerScope: 200,
    personal: [NOTE], projects: [{ id: 'app-0123456789ab', path: '/home/me/src/app', notes: [PROJECT_NOTE] }], ...over,
  }
}
function remote(over: Partial<MemoryRemote> = {}): MemoryRemote {
  return {
    overview: () => ok(overview()),
    readNote: (_ref, id) => ok({ ok: true as const, value: id === 'ci' ? PROJECT_NOTE : NOTE }),
    saveNote: request => ok({ ok: true as const, value: { ...NOTE, title: request.title, body: request.body } }),
    deleteNote: () => ok({ ok: true as const, value: NOTE }),
    ...over,
  }
}
const SETTINGS: MemorySettingsSnapshot = { status: 'ready', value: { enabled: true, autoSave: true }, writable: true }

async function page(options: { remote?: MemoryRemote; settings?: MemorySettingsSnapshot; setSetting?: (field: 'enabled' | 'autoSave', value: boolean) => Promise<boolean> } = {}) {
  const memory = new MemoryController(options.remote ?? remote())
  const setSetting = options.setSetting ?? vi.fn(() => Promise.resolve(true))
  const view = render(
    <MemorySection
      memory={memory} t={t} setSetting={setSetting}
      useMemoryState={sel => sel(memory.state.getSnapshot())}
      useMemorySettings={hook(options.settings ?? SETTINGS)}
    />,
  )
  await act(async () => { await memory.refresh() })
  view.rerender(
    <MemorySection
      memory={memory} t={t} setSetting={setSetting}
      useMemoryState={hook(memory.state.getSnapshot())}
      useMemorySettings={hook(options.settings ?? SETTINGS)}
    />,
  )
  return { ...view, memory, setSetting }
}

describe('Settings > Memory', () => {
  it('lists notes by scope with the switches on', async () => {
    const view = await page()
    const personal = view.container.querySelector('[data-memory-group="personal"]')
    expect(personal?.textContent).toContain('Uses fish shell')
    expect(personal?.textContent).toContain('1 of 200')
    expect(view.container.querySelector('[data-memory-group="app-0123456789ab"]')?.textContent).toContain('CI is GitHub Actions')
    expect(view.getByRole('switch', { name: 'Memory' }).getAttribute('aria-checked')).toBe('true')
    expect(view.getByRole('switch', { name: 'Let the agent save notes without asking' }).getAttribute('aria-checked')).toBe('true')
    expect(view.container.textContent).toContain('Files are in ~/.zerobounds/memory.')
  })

  it('writes the switches to the memory settings entry and locks the second while memory is off', async () => {
    const setSetting = vi.fn(() => Promise.resolve(true))
    const view = await page({ setSetting, settings: { status: 'ready', value: { enabled: false, autoSave: true }, writable: true } })
    expect(view.getByRole('switch', { name: 'Let the agent save notes without asking' }).hasAttribute('disabled')).toBe(true)
    fireEvent.click(view.getByRole('switch', { name: 'Memory' }))
    expect(setSetting).toHaveBeenCalledWith('enabled', true)
    const locked = await page({ settings: { status: 'unavailable', value: undefined, writable: false } })
    expect(locked.getAllByRole('switch', { name: 'Memory' }).at(-1)?.hasAttribute('disabled')).toBe(true)
  })

  it('opens a note, edits it and deletes it', async () => {
    const saved: MemoryWriteRequest[] = []
    const deleted: string[] = []
    const view = await page({
      remote: remote({
        saveNote: (request) => {
          saved.push(request)
          return ok({ ok: true as const, value: { ...NOTE, title: request.title, body: request.body } })
        },
        deleteNote: (_ref, id) => { deleted.push(id); return ok({ ok: true as const, value: NOTE }) },
      }),
    })
    fireEvent.click(view.getByRole('button', { name: 'Open Uses fish shell' }))
    await waitFor(() => { expect(document.querySelector('[data-memory-view]')?.textContent).toContain('Write commands for fish.') })
    fireEvent.click(document.querySelector('[data-memory-edit]') as HTMLElement)
    const title = document.querySelector<HTMLInputElement>('[data-memory-title]')
    expect(title?.value).toBe('Uses fish shell')
    fireEvent.change(title as HTMLInputElement, { target: { value: 'Uses the fish shell' } })
    await act(async () => { fireEvent.click(document.querySelector('[data-memory-save]') as HTMLElement) })
    expect(saved).toEqual([{ scope: 'personal', id: 'uses-fish-shell', title: 'Uses the fish shell', body: 'Write commands for **fish**.', tags: ['shell'] }])
    await waitFor(() => { expect(document.querySelector('[data-memory-view]')).not.toBeNull() })
    fireEvent.click(document.querySelector('[data-memory-delete]') as HTMLElement)
    await act(async () => { fireEvent.click(document.querySelector('[data-memory-confirm-delete]') as HTMLElement) })
    expect(deleted).toEqual(['uses-fish-shell'])
  })

  it('creates a note in a chosen scope and shows a refusal', async () => {
    const view = await page({
      remote: remote({ saveNote: () => ok({ ok: false as const, error: 'Not saved: the note contains what looks like a secret (a Zerobounds API key on line 1 of the body).', code: 'MEMORY_SECRET' }) }),
    })
    fireEvent.click(view.getByRole('button', { name: 'New note' }))
    const scope = document.querySelector<HTMLSelectElement>('[data-memory-scope]')
    expect([...(scope?.options ?? [])].map(option => option.textContent)).toEqual(['Personal', '/home/me/src/app', 'Another project folder…'])
    fireEvent.change(document.querySelector('[data-memory-title]') as HTMLElement, { target: { value: 'Key' } })
    fireEvent.change(document.querySelector('[data-memory-body]') as HTMLElement, { target: { value: 'zbt_abcdefgh12345678' } })
    await act(async () => { fireEvent.click(document.querySelector('[data-memory-save]') as HTMLElement) })
    expect(document.querySelector('[data-memory-error]')?.textContent).toContain('looks like a secret')
  })
})

describe('note tool rows', () => {
  const common = { useDisclosure: () => [false, () => {}] as never, callId: 'c1', openFile: () => {}, loadImage: () => Promise.resolve(''), t } as const

  it('says "Saved a note: <title>" and shows the note it saved', () => {
    const args = PartialArguments.fromObject({ title: 'Uses fish shell', body: 'Write commands for **fish**.', tags: ['shell'], scope: 'personal' })
    const block = { kind: 'tool-result', seq: 3, time: 0, callId: 'c1', name: 'note_write', args, call: null, callTime: null, content: [{ type: 'text', text: 'Saved personal note' }], isError: false, meta: { id: 'uses-fish-shell', scope: 'personal', title: 'Uses fish shell', action: 'created' }, subCalls: [] }
    const view = render(createElement(NoteToolRow, { ...common, toolName: 'note_write', phase: 'result', block } as never))
    expect(view.container.textContent).toContain('Saved a note: Uses fish shell')
    fireEvent.click(view.getByText('Saved a note: Uses fish shell'))
    expect(view.container.querySelector('[data-note-row-details]')?.textContent).toContain('Personal note')
    expect(view.container.querySelector('[data-note-row-details]')?.textContent).toContain('#shell')
  })

  it('names updates, failures and the other note tools', () => {
    const result = (name: string, args: object, over: object) => ({ kind: 'tool-result', seq: 3, time: 0, callId: 'c1', name, args: PartialArguments.fromObject(args), call: null, callTime: null, content: [{ type: 'text', text: 'Error: not saved' }], isError: false, subCalls: [], ...over })
    const row = (name: string, args: object, over: object) => render(createElement(NoteToolRow, { ...common, toolName: name, phase: 'result', block: result(name, args, over) } as never)).container.textContent
    expect(row('note_write', { title: 'T', body: 'b' }, { meta: { action: 'updated', title: 'T' } })).toContain('Updated a note: T')
    expect(row('note_write', { title: 'T', body: 'b' }, { isError: true })).toContain('Couldn’t save a note: T')
    expect(row('note_read', { id: 'ci' }, { meta: { title: 'CI is GitHub Actions' } })).toContain('Read a note: CI is GitHub Actions')
    expect(row('note_list', { query: 'lint' }, {})).toContain('Searched notes: lint')
    expect(row('note_delete', { id: 'ci' }, { meta: { title: 'CI' } })).toContain('Deleted a note: CI')
  })
})
