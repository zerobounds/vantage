/**
 * Settings > Memory: the two memory switches and every note, personal first,
 * then one group per project. A note opens in a dialog to read, edit or
 * delete; "New note" writes one by hand. Saves from this page go through the
 * same checks as the agent's (size, count, no secrets).
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { Button, MarkdownText, Modal, Switch, Tag, relativeTime, type MarkdownLabels } from '@deepseek-ai/dsh-client-ui-primitives'
import type { SnapshotSelectorHook } from '@deepseek-ai/dsh-client-ui-slots'
import type { MemoryOverview, MemoryWriteRequest, NoteSummary, NoteView } from '@deepseek-ai/dsh-memory/types'
import type { MemoryController, MemoryOverviewState, MemorySettings } from './controller.ts'
import type { MemoryLocaleKey } from './locales.ts'
import css from './MemorySection.module.css'

/** Localized copy lookup bound to the `memory` namespace. */
export type MemoryT = (key: MemoryLocaleKey, values?: Record<string, string | number>) => string

/** The `memory` settings entry as the shared configuration form reports it. */
export interface MemorySettingsSnapshot {
  status: 'loading' | 'ready' | 'unavailable'
  value: MemorySettings | undefined
  writable: boolean
}

/** Hooks and actions the registration supplies. */
export interface MemorySectionProps {
  memory: MemoryController
  useMemoryState: SnapshotSelectorHook<MemoryOverviewState>
  useMemorySettings: SnapshotSelectorHook<MemorySettingsSnapshot>
  /** Write one switch. */
  setSetting: (field: 'enabled' | 'autoSave', value: boolean) => Promise<boolean>
  t: MemoryT
}

/**
 * Markdown chrome copy for note bodies.
 * @param t - the namespace's copy.
 * @returns the labels.
 */
export function markdownLabels(t: MemoryT): MarkdownLabels {
  return {
    code: { copyLabel: t('markdown.copy'), copiedLabel: t('markdown.copied'), toolbarLabels: { codeLabel: t('markdown.code'), wrapLabel: t('markdown.wrap'), unwrapLabel: t('markdown.unwrap') } },
    footnotes: t('markdown.footnotes'),
  }
}

function updatedLabel(iso: string, t: MemoryT): string {
  const at = Date.parse(iso)
  if (Number.isNaN(at)) return t('notes.updated', { date: iso })
  const rel = relativeTime(at, Date.now())
  const format = new Intl.RelativeTimeFormat(document.documentElement.lang || undefined, { numeric: 'auto' })
  const date = rel.unit === 'now' ? format.format(0, 'second') : format.format(-rel.n, rel.unit === 'minutes' ? 'minute' : rel.unit === 'hours' ? 'hour' : rel.unit === 'days' ? 'day' : rel.unit === 'months' ? 'month' : 'year')
  return t('notes.updated', { date })
}

function shortPath(path: string): string {
  const parts = path.split(/[\\/]/u).filter(Boolean)
  return parts.length <= 3 ? path : `…/${parts.slice(-3).join('/')}`
}

/** The dialog's state: reading a note, editing it, writing a new one, or confirming a deletion. */
type Dialog =
  | { kind: 'closed' }
  | { kind: 'view'; note: NoteView }
  | { kind: 'edit'; note: NoteView | null }
  | { kind: 'delete'; note: NoteView }

/** Where a new note goes: personal, a known project, or a typed folder. */
type ScopeChoice = 'personal' | `project:${string}` | 'other'

/**
 * Render the Memory page.
 * @param props - see {@link MemorySectionProps}.
 * @returns the page.
 */
export function MemorySection({ memory, useMemoryState, useMemorySettings, setSetting, t }: MemorySectionProps) {
  const state = useMemoryState(value => value)
  const settings = useMemorySettings(value => value)
  const [dialog, setDialog] = useState<Dialog>({ kind: 'closed' })
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [pending, setPending] = useState<{ field: 'enabled' | 'autoSave'; value: boolean } | null>(null)
  const opener = useRef<HTMLElement | null>(null)
  const labels = useMemo(() => markdownLabels(t), [t])

  useEffect(() => { void memory.refresh() }, [memory])

  const overview = state.overview
  const enabled = pending?.field === 'enabled' ? pending.value : settings.value?.enabled ?? overview?.enabled ?? true
  const autoSave = pending?.field === 'autoSave' ? pending.value : settings.value?.autoSave ?? overview?.autoSave ?? true
  const locked = settings.status !== 'ready' || !settings.writable
  const toggle = (field: 'enabled' | 'autoSave', value: boolean) => {
    setPending({ field, value })
    void setSetting(field, value).finally(() => { setPending(null); void memory.refresh() })
  }

  const close = () => {
    if (busy) return
    setDialog({ kind: 'closed' })
    setError(null)
    opener.current?.focus()
  }
  const open = async (note: NoteSummary, target: HTMLElement) => {
    opener.current = target
    setError(null)
    const result = await memory.read(note)
    if ('note' in result) setDialog({ kind: 'view', note: result.note })
    else setError(result.error)
  }

  return (
    <div className={css.page} data-memory-page="">
      <header className={css.header}>
        <h2 className={css.heading} tabIndex={-1}>{t('title')}</h2>
        <p className={css.intro}>{t('intro')}</p>
      </header>

      <section className={css.group} aria-label={t('title')}>
        <div className={css.row}>
          <div className={css.rowText}>
            <p className={css.rowTitle} id="memory-enabled-label">{t('toggle.enabled')}</p>
            <p className={css.rowHint} id="memory-enabled-hint">{t('toggle.enabledHint')}</p>
          </div>
          <Switch
            checked={enabled} label={t('toggle.enabled')} describedBy="memory-enabled-hint"
            disabled={locked || pending !== null} title={locked && settings.status === 'unavailable' ? t('toggle.locked') : undefined}
            onChange={(next) => { toggle('enabled', next) }}
          />
        </div>
        <div className={css.row}>
          <div className={css.rowText}>
            <p className={css.rowTitle}>{t('toggle.autoSave')}</p>
            <p className={css.rowHint} id="memory-autosave-hint">{t('toggle.autoSaveHint')}</p>
          </div>
          <Switch
            checked={autoSave} label={t('toggle.autoSave')} describedBy="memory-autosave-hint"
            disabled={locked || !enabled || pending !== null}
            onChange={(next) => { toggle('autoSave', next) }}
          />
        </div>
      </section>

      <section className={css.group} aria-labelledby="memory-notes-heading">
        <div className={css.notesHead}>
          <h3 className={css.groupTitle} id="memory-notes-heading">{t('notes.heading')}</h3>
          <Button
            variant="outline" size="sm" data-memory-new=""
            onClick={(event) => { opener.current = event.currentTarget; setError(null); setDialog({ kind: 'edit', note: null }) }}
          >
            {t('notes.new')}
          </Button>
        </div>
        {error !== null && dialog.kind === 'closed' && <p className={css.errorNote} role="alert">{error}</p>}
        <NoteGroups state={state} t={t} onOpen={(note, target) => { void open(note, target) }} onRetry={() => { void memory.refresh() }} />
        {overview !== null && <p className={css.hint}>{t('notes.location', { path: overview.location })}</p>}
      </section>

      {dialog.kind === 'view' && (
        <Modal
          open onClose={close} title={dialog.note.title} closeLabel={t('editor.close')}
          description={[dialog.note.scope === 'personal' ? t('notes.personal') : shortPath(projectPath(overview, dialog.note) ?? ''), updatedLabel(dialog.note.updated, t)].filter(Boolean).join(' · ')}
          footer={(
            <>
              <Button variant="ghost" data-memory-delete="" onClick={() => { setDialog({ kind: 'delete', note: dialog.note }) }}>{t('editor.delete')}</Button>
              <Button variant="primary" data-memory-edit="" data-modal-autofocus="" onClick={() => { setDialog({ kind: 'edit', note: dialog.note }) }}>{t('editor.edit')}</Button>
            </>
          )}
        >
          <div className={css.viewBody} data-memory-view="">
            {dialog.note.tags.length > 0 && <div className={css.tags}>{dialog.note.tags.map(tag => <Tag key={tag} tone="neutral">{tag}</Tag>)}</div>}
            <MarkdownText text={dialog.note.body} labels={labels} omitHtml />
          </div>
        </Modal>
      )}
      {dialog.kind === 'edit' && (
        <NoteEditor
          note={dialog.note} overview={overview} busy={busy} error={error} t={t}
          onCancel={close}
          onSave={async (request) => {
            setBusy(true)
            setError(null)
            const result = await memory.save(request)
            setBusy(false)
            if ('note' in result) setDialog({ kind: 'view', note: result.note })
            else setError(result.error)
          }}
        />
      )}
      {dialog.kind === 'delete' && (
        <Modal
          open onClose={close} title={t('delete.title')} tone="warning" closeLabel={t('editor.close')}
          description={t('delete.description', { title: dialog.note.title })}
          footer={(
            <>
              <Button variant="ghost" disabled={busy} onClick={() => { setDialog({ kind: 'view', note: dialog.note }) }}>{t('editor.cancel')}</Button>
              <Button
                variant="primary" disabled={busy} data-modal-autofocus="" data-memory-confirm-delete=""
                onClick={() => {
                  setBusy(true)
                  void memory.remove(dialog.note).then((failed) => {
                    setBusy(false)
                    if (failed === null) { setDialog({ kind: 'closed' }); opener.current = null } else setError(failed)
                  })
                }}
              >
                {busy ? t('delete.deleting') : t('delete.confirm')}
              </Button>
            </>
          )}
        >
          {error !== null && <p className={css.errorNote} role="alert">{error}</p>}
        </Modal>
      )}
    </div>
  )
}

function projectPath(overview: MemoryOverview | null, note: Pick<NoteSummary, 'projectId'>): string | undefined {
  return overview?.projects.find(project => project.id === note.projectId)?.path
}

function NoteGroups({ state, t, onOpen, onRetry }: {
  state: MemoryOverviewState
  t: MemoryT
  onOpen: (note: NoteSummary, target: HTMLElement) => void
  onRetry: () => void
}) {
  const overview = state.overview
  if (overview === null) {
    return state.failed
      ? <p className={css.errorNote} role="alert">{t('notes.loadFailed')} <button type="button" className={css.inlineLink} onClick={onRetry}>{t('notes.retry')}</button></p>
      : <p className={css.muted}>{t('notes.loading')}</p>
  }
  if (overview.personal.length === 0 && overview.projects.length === 0) return <p className={css.muted} data-memory-empty="">{t('notes.empty')}</p>
  return (
    <div className={css.groups}>
      <NoteGroup title={t('notes.personal')} hint={t('notes.personalHint')} notes={overview.personal} max={overview.maxNotesPerScope} t={t} onOpen={onOpen} scope="personal" />
      {overview.projects.map(project => (
        <NoteGroup key={project.id} title={shortPath(project.path)} fullTitle={project.path} hint={t('notes.projectHint')} notes={project.notes} max={overview.maxNotesPerScope} t={t} onOpen={onOpen} scope={project.id} />
      ))}
    </div>
  )
}

function NoteGroup({ title, fullTitle, hint, notes, max, t, onOpen, scope }: {
  title: string
  fullTitle?: string
  hint: string
  notes: readonly NoteSummary[]
  max: number
  t: MemoryT
  onOpen: (note: NoteSummary, target: HTMLElement) => void
  scope: string
}) {
  return (
    <div className={css.noteGroup} data-memory-group={scope}>
      <div className={css.noteGroupHead}>
        <p className={css.noteGroupTitle} title={fullTitle}>{title}</p>
        <p className={css.noteGroupCount}>{t('notes.count', { count: notes.length, max })}</p>
      </div>
      <p className={css.rowHint}>{hint}</p>
      {notes.length === 0
        ? <p className={css.muted}>{t('notes.groupEmpty')}</p>
        : (
          <ul className={css.list}>
            {notes.map(note => (
              <li key={note.id}>
                <button
                  type="button" className={css.note} data-memory-note={note.id} aria-label={t('notes.open', { title: note.title })}
                  onClick={(event) => { onOpen(note, event.currentTarget) }}
                >
                  <span className={css.noteTitle}>{note.title}</span>
                  {note.summary !== '' && note.summary !== note.title && <span className={css.noteSummary}>{note.summary}</span>}
                  <span className={css.noteMeta}>
                    {note.tags.map(tag => <Tag key={tag} tone="quiet">{`#${tag}`}</Tag>)}
                    <span className={css.noteDate}>{updatedLabel(note.updated, t)}</span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
    </div>
  )
}

function NoteEditor({ note, overview, busy, error, t, onCancel, onSave }: {
  note: NoteView | null
  overview: MemoryOverview | null
  busy: boolean
  error: string | null
  t: MemoryT
  onCancel: () => void
  onSave: (request: MemoryWriteRequest) => Promise<void>
}) {
  const [title, setTitle] = useState(note?.title ?? '')
  const [body, setBody] = useState(note?.body ?? '')
  const [tags, setTags] = useState(note?.tags.join(', ') ?? '')
  const [scope, setScope] = useState<ScopeChoice>(note === null ? 'personal' : note.scope === 'personal' ? 'personal' : `project:${note.projectId ?? ''}`)
  const [folder, setFolder] = useState('')
  const canSave = !busy && title.trim() !== '' && body.trim() !== '' && (scope !== 'other' || folder.trim() !== '')
  const submit = () => {
    if (!canSave) return
    const tagList = tags.split(',').map(tag => tag.trim()).filter(Boolean)
    const ref = scope === 'personal'
      ? { scope: 'personal' as const }
      : scope === 'other'
        ? { scope: 'project' as const, projectPath: folder.trim() }
        : { scope: 'project' as const, projectId: scope.slice('project:'.length) }
    // The summary is left out so an edit keeps the one the agent gave, if any.
    void onSave({ ...ref, id: note?.id ?? null, title, body, tags: tagList })
  }
  return (
    <Modal
      open onClose={onCancel} title={note === null ? t('editor.newTitle') : t('editor.editTitle')} closeLabel={t('editor.close')}
      contentClassName={css.editorContent ?? ''}
      footer={(
        <>
          <Button variant="ghost" disabled={busy} onClick={onCancel}>{t('editor.cancel')}</Button>
          <Button variant="primary" disabled={!canSave} data-memory-save="" onClick={submit}>{busy ? t('editor.saving') : t('editor.save')}</Button>
        </>
      )}
    >
      <form className={css.form} data-memory-editor="" onSubmit={(event) => { event.preventDefault(); submit() }}>
        {note === null && (
          <label className={css.field}>
            <span className={css.label}>{t('editor.scope')}</span>
            <select className={css.input} value={scope} disabled={busy} onChange={(event) => { setScope(event.currentTarget.value as ScopeChoice) }} data-memory-scope="">
              <option value="personal">{t('notes.personal')}</option>
              {overview?.projects.map(project => <option key={project.id} value={`project:${project.id}`}>{project.path}</option>)}
              <option value="other">{t('editor.scopeOther')}</option>
            </select>
          </label>
        )}
        {note === null && scope === 'other' && (
          <label className={css.field}>
            <span className={css.label}>{t('editor.folder')}</span>
            <input className={css.input} value={folder} disabled={busy} placeholder={t('editor.folderPlaceholder')} onChange={(event) => { setFolder(event.currentTarget.value) }} data-memory-folder="" />
          </label>
        )}
        <label className={css.field}>
          <span className={css.label}>{t('editor.title')}</span>
          <input className={css.input} value={title} disabled={busy} maxLength={120} data-modal-autofocus="" onChange={(event) => { setTitle(event.currentTarget.value) }} data-memory-title="" />
        </label>
        <label className={css.field}>
          <span className={css.label}>{t('editor.body')}</span>
          <textarea className={css.textarea} value={body} disabled={busy} rows={10} placeholder={t('editor.bodyPlaceholder')} onChange={(event) => { setBody(event.currentTarget.value) }} data-memory-body="" />
        </label>
        <label className={css.field}>
          <span className={css.label}>{t('editor.tags')}</span>
          <input className={css.input} value={tags} disabled={busy} placeholder={t('editor.tagsPlaceholder')} onChange={(event) => { setTags(event.currentTarget.value) }} data-memory-tags="" />
        </label>
        {error !== null && <p className={css.errorNote} role="alert" data-memory-error="">{error}</p>}
        <button type="submit" hidden aria-hidden tabIndex={-1} />
      </form>
    </Modal>
  )
}
