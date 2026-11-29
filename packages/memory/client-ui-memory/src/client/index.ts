/**
 * Memory in the Web UI (and the Desktop app, which runs the same UI):
 *
 * - Settings > Memory (`settings.section`): the "Memory" and "Let the agent
 *   save notes without asking" switches, written to the Host's `memory`
 *   settings entry, and every note by scope, to read, edit, delete or create;
 * - the chat rows of the note tools (`tool.call.toolview`): "Saved a note:
 *   <title>" and the like, expandable to the note's content.
 *
 * Notes come from the Host's `memory` Remote namespace (owner-only for
 * LiveShare viewers); the browser never reads note files itself.
 */
import type { Context } from '@deepseek-ai/cordis'
import { createElement } from 'react'
// Type-only: declares ctx.remote and the generated `memory` namespace.
import type {} from '@deepseek-ai/dsh-api-remotes/client'
// Type-only: the locale plugin's Context merge (ctx.locale).
import type {} from '@deepseek-ai/dsh-client-locale/client'
// Type-only service merge for ctx.slots.
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
// Type-only: the `settings.section` slots and ctx.configForms.
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
// Type-only: the `tool.call.toolview` keyed slot.
import type {} from '@deepseek-ai/dsh-client-ui-tool/client'
import { IconListPenOutlineMedium } from '@deepseek-ai/dsh-client-ui-primitives'
import { MemoryController, type MemoryRemote, type MemorySettings } from './controller.ts'
import { en, NS, zh, type MemoryLocaleKey } from './locales.ts'
import { MemorySection, type MemorySettingsSnapshot } from './MemorySection.tsx'
import { NoteToolRow } from './NoteToolRow.tsx'

export { MemoryController, refOf } from './controller.ts'
export type { MemoryOverviewState, MemoryRemote, MemorySettings, RemoteResult } from './controller.ts'
export type { MemoryLocaleKey } from './locales.ts'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** Settings > Memory and the note tool rows. */
    'memory': MemoryLocaleKey
  }
}

/** Settings entry id of the Host memory plugin. */
export const MEMORY_NS = 'memory'

/** Settings section id of the Memory page. */
export const MEMORY_SECTION = 'memory'

/** Required services. */
export const inject = ['slots', 'locale', 'remote', 'remote.memory', 'configForms']

/**
 * Register Settings > Memory and the note tool rows.
 * @param ctx - Client root context.
 */
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.locale.register(NS, { en, zh }), 'ui-memory: dictionaries')
  const t = ctx.locale.bind(NS)
  const remote: MemoryRemote = ctx.remote.memory
  const memory = new MemoryController(remote)
  const form = ctx.configForms.get<MemorySettings>(MEMORY_NS)
  // One projection per form snapshot, so selectors over it stay referentially stable.
  let lastForm: unknown
  let lastProjection: MemorySettingsSnapshot | undefined
  const settings = {
    getSnapshot: (): MemorySettingsSnapshot => {
      const current = form.getSnapshot()
      if (current !== lastForm || lastProjection === undefined) {
        lastForm = current
        lastProjection = { status: current.status, value: current.value, writable: current.writable }
      }
      return lastProjection
    },
    subscribe: (listener: () => void) => form.subscribe(listener),
  }
  const setSetting = (field: 'enabled' | 'autoSave', value: boolean): Promise<boolean> => form.set(field, value).catch(() => false)
  ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section', id: MEMORY_SECTION, order: 30, label: () => t('title'), locale: NS,
    inject: () => ({ hooks: { memoryState: memory.state, memorySettings: settings }, memory, setSetting }),
  }, MemorySection))
  ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
    name: 'settings.section.icon', id: MEMORY_SECTION,
  }, ({ size }: { size: number }) => createElement(IconListPenOutlineMedium, { size })))
  for (const key of ['note_write', 'note_read', 'note_list', 'note_delete']) {
    ctx.slots.inject('tool.call.toolview', () => ctx.slots.register({ name: 'tool.call.toolview', key, locale: NS }, NoteToolRow))
  }
}
