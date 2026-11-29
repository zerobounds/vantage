/**
 * Note-taking memory that persists across sessions. Owns the note files under
 * `$DSH_HOME/memory` (`ctx.memory`, also the `memory` Remote namespace for the
 * Notes page), the note index each agent request series starts with, the
 * `/notes` command, and a guard that keeps file tools out of the note
 * directory. The model-facing tools live in `@deepseek-ai/dsh-tool-memory`.
 *
 * Two settings are volatile, so the Settings page changes them without a
 * reload: `enabled` (off: no note tools and no index) and `autoSave` (off: each
 * note save or deletion asks the user first).
 * @module @deepseek-ai/dsh-memory
 */

import { homedir } from 'node:os'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { stat } from 'node:fs/promises'
import type { Context, Volatile } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { z as zod } from 'zod'
import type { Agent, PreStepDecision } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { CommandDefinitionId } from '@deepseek-ai/dsh-commands/types'
import type {} from '@deepseek-ai/dsh-commands'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-projection'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-working-directory'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { diffIndex, entryDigest, entryKey, renderDelta, renderIndex, RETIRED_TEXT } from './index-render.ts'
import { projectOf, PROJECT_ID, type ProjectRef } from './project.ts'
import { MemoryError, NoteStore, summaryOf, type NoteWrite, type NoteWriteOutcome, type ScopeTarget } from './store.ts'
import type {
  MemoryOverview, MemoryProjectView, MemoryResult, MemoryScopeRef, MemoryWriteRequest, NoteScope, NoteSummary, NoteView,
} from './types.ts'

export type * from './types.ts'
export { MemoryError, NoteStore, NOTE_ID, summaryOf } from './store.ts'
export type { MemoryErrorCode, NoteStoreLimits, NoteWrite, NoteWriteOutcome, ScopeTarget } from './store.ts'
export { findSecrets, redactSecrets, describeSecrets } from './secrets.ts'
export type { SecretFinding } from './secrets.ts'
export { projectOf, projectIdOf, PROJECT_ID } from './project.ts'
export type { ProjectRef } from './project.ts'
export { parseNote, serializeNote } from './front-matter.ts'
export { renderIndex, renderDelta, diffIndex, entryDigest, entryKey, escapeIndexText, INDEX_INTRO, RETIRED_TEXT } from './index-render.ts'

/** Durable attribution of one note-index message. */
export interface MemoryIndexSource {
  readonly kind: 'memory-index'
  readonly form: 'catalog'
  /** Marks a complete index rather than an update to the previous one. */
  readonly baseline?: true
  /** Marks the notice that memory was turned off. */
  readonly retired?: true
  /** Project scope the index covers; null without one. */
  readonly projectId: string | null
  /** `scope:id` → digest of every note the model now knows about. */
  readonly entries: Readonly<Record<string, string>>
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /**
     * The note index; readers preserve the content without this producer, whose
     * projection uses `entries` to send only changes.
     * @persistenceAttribution
     */
    'memory-index': MemoryIndexSource
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    memory: MemoryService
  }
}

/** Plugin configuration. */
export interface Config {
  /** Give agents the note tools and the note index. */
  enabled: Volatile<boolean>
  /** Save and delete notes without asking; off asks the user each time. */
  autoSave: Volatile<boolean>
  /** Largest note file in UTF-8 bytes. */
  maxNoteBytes: number
  /** Most notes in each scope (personal, and each project). */
  maxNotesPerScope: number
  /** Cap on one note-index message in UTF-8 bytes. */
  indexMaxBytes: number
}

/** Raw configuration accepted from cordis.yml. */
export interface ConfigInput {
  enabled?: boolean
  autoSave?: boolean
  maxNoteBytes?: number
  maxNotesPerScope?: number
  indexMaxBytes?: number
}

export const Config: z<ConfigInput, Config> = z.object({
  enabled: z.boolean().default(true).volatile(),
  autoSave: z.boolean().default(true).volatile(),
  maxNoteBytes: z.natural().min(512).max(262_144).default(8192),
  maxNotesPerScope: z.natural().min(1).max(10_000).default(200),
  indexMaxBytes: z.natural().min(256).max(65_536).default(3072),
})

export const name = 'memory'

/** Projection of the note index the model currently holds in one Session. */
const VisibleIndex = zod.object({
  projectId: zod.string().nullable(),
  entries: zod.record(zod.string(), zod.string()),
  seqs: zod.array(zod.number()),
}).nullable()
type VisibleIndex = zod.infer<typeof VisibleIndex>

/** Tools that write files by path; the note directory is closed to them. */
const PATH_WRITING_TOOLS: Readonly<Record<string, readonly string[]>> = {
  write: ['file_path'],
  edit: ['file_path'],
  str_replace_editor: ['path'],
}

function shortPath(path: string): string {
  const home = homedir()
  return path === home || path.startsWith(`${home}${sep}`) ? `~${path.slice(home.length)}` : path
}

function failure<T>(error: unknown): MemoryResult<T> {
  if (error instanceof MemoryError) return { ok: false, error: error.message, code: error.code }
  return { ok: false, error: error instanceof Error ? error.message : String(error), code: 'MEMORY_FAILED' }
}

function dateOnly(iso: string): string {
  return /^\d{4}-\d{2}-\d{2}/u.exec(iso)?.[0] ?? iso
}

/** Note files, the note index and the `memory` Remote namespace. */
export class MemoryService extends TypertRemoteService {
  static inject = ['sessionProjections']

  /** The note files. */
  readonly store: NoteStore
  /** Store revision each Session's index was last checked at. */
  private readonly checked = new WeakMap<Session, number>()

  /**
   * @param ctx - Host context with `sessionProjections`.
   * @param config - validated plugin configuration.
   */
  constructor(ctx: Context, private readonly config: Config) {
    super(ctx, 'memory')
    this.store = new NoteStore(join(resolveDshHome(), 'memory'), () => ({
      maxNoteBytes: config.maxNoteBytes, maxNotesPerScope: config.maxNotesPerScope,
    }))
    const projection = ctx.sessionProjections.register<'memoryIndex', VisibleIndex>({
      key: 'memoryIndex',
      stateVersion: 1,
      stateSchema: VisibleIndex,
      init: () => null,
      apply: foldVisibleIndex,
    })
    // A failed registration fails each request through the listener below; keep it out of unhandled rejections.
    projection.catch((error: unknown) => { ctx.logger.warn('memory index projection unavailable: %o', error) })
    ctx.on('agent/pre-step', async ({ agent, messages, step, signal }, next): Promise<PreStepDecision> => {
      const handle = await projection
      const decision = await next()
      if (decision.kind === 'reject' || signal.aborted) return decision
      // The loop skips an empty first step and an emptied offered continuation.
      if (decision.messages.length === 0 && (step === 1 || messages.length > 0)) return decision
      let message: UserMessage | undefined
      try {
        message = await this.indexMessage(agent, handle.stateOf(agent.session), step)
      } catch (error) {
        // The index is optional context: a failed read must not fail the request.
        ctx.logger.warn('memory index unavailable: %o', error)
        return decision
      }
      if (message === undefined) return decision
      const lastClaimed = decision.messages.findLastIndex(entry => messages.includes(entry))
      return { ...decision, messages: decision.messages.toSpliced(lastClaimed + 1, 0, message) }
    })
    ctx.inject(['commands'], (commandCtx) => { this.registerCommand(commandCtx) })
    ctx.inject(['tools'], (toolsCtx) => {
      toolsCtx.effect(() => toolsCtx.tools.guard(exec => this.pathGuard(exec)), 'memory: keep file tools out of the note directory')
    })
  }

  /** Whether agents get the note tools and the note index. */
  get enabled(): boolean {
    return this.config.enabled.get()
  }

  /** Whether note saves and deletions skip the approval question. */
  get autoSave(): boolean {
    return this.config.autoSave.get()
  }

  /** The note limits. */
  get limits(): { maxNoteBytes: number; maxNotesPerScope: number } {
    return { maxNoteBytes: this.config.maxNoteBytes, maxNotesPerScope: this.config.maxNotesPerScope }
  }

  /**
   * The project an agent works in.
   * @param agent - the calling agent.
   * @returns its project, from the Session's working directory.
   */
  async projectFor(agent: Agent): Promise<ProjectRef> {
    const workingDirectory = this.ctx.get('workingDirectory')
    const cwd = workingDirectory?.get(agent.session) ?? agent.session.header.cwd ?? process.cwd()
    return projectOf(cwd)
  }

  /**
   * The scope a tool call addresses.
   * @param scope - personal or project.
   * @param agent - the calling agent; required for a project note.
   * @returns the scope target.
   * @throws {MemoryError} `MEMORY_NO_PROJECT` for a project note without an agent.
   */
  async targetFor(scope: NoteScope, agent: Agent | undefined): Promise<ScopeTarget> {
    if (scope === 'personal') return { scope }
    if (agent === undefined) throw new MemoryError('Project notes need a session with a workspace; use scope "personal".', 'MEMORY_NO_PROJECT')
    return { scope, project: await this.projectFor(agent) }
  }

  /**
   * Save a note.
   * @param target - personal, or a project.
   * @param write - the note.
   * @returns the outcome.
   * @throws {MemoryError} when the note is refused.
   */
  async write(target: ScopeTarget, write: NoteWrite): Promise<NoteWriteOutcome> {
    return this.store.write(target, write)
  }

  /**
   * Notes of one scope, newest first.
   * @param target - personal, or a project.
   * @returns the notes with bodies.
   */
  async list(target: ScopeTarget): Promise<readonly NoteView[]> {
    return this.store.list(target)
  }

  /**
   * Delete a note.
   * @param target - personal, or a project.
   * @param id - the note's id.
   * @returns the deleted note.
   * @throws {MemoryError} `MEMORY_NOT_FOUND` when there is none.
   */
  async delete(target: ScopeTarget, id: string): Promise<NoteView> {
    return this.store.delete(target, id)
  }

  private async indexMessage(agent: Agent, visible: VisibleIndex, step: number): Promise<UserMessage | undefined> {
    const session = agent.session
    if (!this.enabled) {
      if (visible === null) return undefined
      return this.indexUserMessage(RETIRED_TEXT, { projectId: visible.projectId, entries: {}, retired: true })
    }
    // Between turn starts only this process's saves can change what the model should know.
    const revision = this.store.revision
    if (visible !== null && step !== 1 && this.checked.get(session) === revision) return undefined
    this.checked.set(session, revision)
    const project = await this.projectFor(agent)
    const personal = (await this.store.list({ scope: 'personal' })).map(summaryOf)
    const projectNotes = (await this.store.list({ scope: 'project', project })).map(summaryOf)
    const current = [...projectNotes, ...personal]
    const entries = Object.fromEntries(current.map(note => [entryKey(note), entryDigest(note)]))
    const maxBytes = this.config.indexMaxBytes
    const full = (replaces: boolean): UserMessage | undefined => {
      const rendered = renderIndex({ personal, project: { path: project.path, notes: projectNotes } }, maxBytes, replaces)
      if (rendered === undefined) {
        return replaces
          ? this.indexUserMessage('<system-reminder>\nThis memory index replaces the earlier one: there are no notes for this workspace or personal notes now.\n</system-reminder>', { projectId: project.id, entries, baseline: true })
          : undefined
      }
      return this.indexUserMessage(rendered.text, { projectId: project.id, entries, baseline: true })
    }
    if (visible === null) return full(false)
    if (visible.projectId !== project.id) return full(true)
    const delta = diffIndex(visible.entries, current)
    if (delta.changed.length === 0 && delta.removed.length === 0) return undefined
    const text = renderDelta(delta, maxBytes)
    return text === undefined ? full(true) : this.indexUserMessage(text, { projectId: project.id, entries })
  }

  private indexUserMessage(text: string, source: Omit<MemoryIndexSource, 'kind' | 'form'>): UserMessage {
    return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'memory-index', form: 'catalog', ...source } })
  }

  private pathGuard(exec: Readonly<ToolExecution>): string | undefined {
    const fields = PATH_WRITING_TOOLS[exec.name]
    if (fields === undefined || typeof exec.arguments !== 'object' || exec.arguments === null) return undefined
    const args: Record<string, unknown> = Object.fromEntries(Object.entries(exec.arguments))
    const cwd = exec.agent === undefined ? process.cwd() : this.ctx.get('workingDirectory')?.get(exec.agent.session) ?? process.cwd()
    for (const field of fields) {
      const value = args[field]
      if (typeof value !== 'string' || value.trim() === '') continue
      const target = resolve(cwd, value.trim().replace(/^~(?=$|[\\/])/u, homedir()))
      const inside = relative(this.store.root, target)
      if (inside === '' || (!inside.startsWith('..') && !isAbsolute(inside))) {
        return 'Memory notes can only be changed with note_write and note_delete, not with file tools.'
      }
    }
    return undefined
  }

  private async resolveRef(ref: MemoryScopeRef): Promise<ScopeTarget> {
    if (ref.scope === 'personal') return { scope: 'personal' }
    if (ref.projectId !== undefined && ref.projectId !== null && ref.projectId !== '') {
      if (!PROJECT_ID.test(ref.projectId)) throw new MemoryError(`"${ref.projectId}" is not a project id.`, 'MEMORY_INVALID')
      const known = (await this.store.projects()).find(project => project.id === ref.projectId)
      if (known === undefined) throw new MemoryError('That project has no notes yet. Pick its folder instead.', 'MEMORY_NO_PROJECT')
      return { scope: 'project', project: known }
    }
    const path = ref.projectPath?.trim() ?? ''
    if (path === '' || !isAbsolute(path)) throw new MemoryError('Choose a project folder (an absolute path) for a project note.', 'MEMORY_NO_PROJECT')
    let isDirectory = false
    try { isDirectory = (await stat(path)).isDirectory() } catch (_missing) { isDirectory = false }
    if (!isDirectory) throw new MemoryError(`${path} is not a folder on this computer.`, 'MEMORY_NO_PROJECT')
    return { scope: 'project', project: await projectOf(path) }
  }

  /**
   * Everything the Notes page shows: the settings, and every note by scope.
   * @returns the overview; note bodies are left out.
   */
  @Remote
  async overview(): Promise<MemoryOverview> {
    const projects: MemoryProjectView[] = []
    for (const project of await this.store.projects()) {
      const notes = (await this.store.list({ scope: 'project', project })).map(summaryOf)
      if (notes.length > 0) projects.push({ id: project.id, path: project.path, notes })
    }
    return {
      enabled: this.enabled,
      autoSave: this.autoSave,
      location: shortPath(this.store.root),
      maxNoteBytes: this.config.maxNoteBytes,
      maxNotesPerScope: this.config.maxNotesPerScope,
      personal: (await this.store.list({ scope: 'personal' })).map(summaryOf),
      projects,
    }
  }

  /**
   * One complete note, for viewing and editing.
   * @param ref - the note's scope.
   * @param id - the note's id.
   * @returns the note, or why it could not be read.
   */
  @Remote
  async readNote(ref: MemoryScopeRef, id: string): Promise<MemoryResult<NoteView>> {
    try {
      const note = await this.store.read(await this.resolveRef(ref), id)
      return note === undefined ? { ok: false, error: 'That note no longer exists.', code: 'MEMORY_NOT_FOUND' } : { ok: true, value: note }
    } catch (error) {
      return failure(error)
    }
  }

  /**
   * Create or replace a note from the Notes page, with the same checks as the agent's saves.
   * @param request - the note and its scope.
   * @returns the saved note, or why it was refused.
   */
  @Remote
  async saveNote(request: MemoryWriteRequest): Promise<MemoryResult<NoteView>> {
    try {
      const target = await this.resolveRef(request)
      const outcome = await this.store.write(target, {
        id: request.id === null || request.id === '' ? undefined : request.id,
        title: request.title, body: request.body, tags: request.tags ?? [], summary: request.summary,
      })
      return { ok: true, value: outcome.note }
    } catch (error) {
      return failure(error)
    }
  }

  /**
   * Delete a note from the Notes page.
   * @param ref - the note's scope.
   * @param id - the note's id.
   * @returns the deleted note, or why it could not be deleted.
   */
  @Remote
  async deleteNote(ref: MemoryScopeRef, id: string): Promise<MemoryResult<NoteSummary>> {
    try {
      return { ok: true, value: summaryOf(await this.store.delete(await this.resolveRef(ref), id)) }
    } catch (error) {
      return failure(error)
    }
  }

  private registerCommand(ctx: Context): void {
    ctx.commands.register({
      definitionId: brandString<CommandDefinitionId>('@deepseek-ai/dsh-memory/notes'),
      name: 'notes',
      description: 'List the notes the agent keeps in memory (personal and this project); add words to search them',
      input: { hint: '[search]' },
      recordInput: false,
      handler: async ({ agent, rawInput }) => ({ kind: 'success', text: await this.notesReport(agent, rawInput.trim()) }),
    })
  }

  private async notesReport(agent: Agent, query: string): Promise<string> {
    const project = await this.projectFor(agent)
    const needle = query.toLowerCase()
    const matches = (note: NoteView) => needle === ''
      || [note.title, note.summary, note.body, ...note.tags].some(text => text.toLowerCase().includes(needle))
    const personal = (await this.store.list({ scope: 'personal' })).filter(matches)
    const projectNotes = (await this.store.list({ scope: 'project', project })).filter(matches)
    const status = !this.enabled
      ? 'Memory is off: the agent has no note tools and sees no notes. Turn it on in Settings > Memory.'
      : this.autoSave ? 'Memory is on; the agent saves notes without asking.' : 'Memory is on; the agent asks before it saves or deletes a note.'
    const row = (note: NoteView) => `  • ${note.title}  (${note.id}${note.tags.length > 0 ? ` · ${note.tags.map(tag => `#${tag}`).join(' ')}` : ''} · ${dateOnly(note.updated)})`
    const group = (label: string, notes: readonly NoteView[]) => notes.length === 0
      ? `${label}: none${needle === '' ? '' : ' match'}`
      : `${label} (${notes.length}):\n${notes.map(row).join('\n')}`
    return [
      query === '' ? status : `Notes matching "${query}":`,
      '',
      group(`This project, ${shortPath(project.path)}`, projectNotes),
      group('Personal', personal),
      '',
      `Files: ${shortPath(this.store.dirOf({ scope: 'project', project }))} and ${shortPath(this.store.dirOf({ scope: 'personal' }))}. View and edit them in Settings > Memory.`,
    ].join('\n')
  }
}

function surfaceRange(event: SessionEvent): { startSeq: number; endSeq: number } | undefined {
  const op = event.surfaceOp
  return typeof op === 'object' ? { startSeq: op.startSeq, endSeq: op.endSeq } : undefined
}

/**
 * Fold one event into the index the model holds: an index message replaces the
 * state (an update keeps the earlier message's position), and a compaction that
 * shadows any of those messages clears it so the next request gets a full index.
 * @param state - index before the event.
 * @param event - committed event.
 * @returns index after the event.
 */
export function foldVisibleIndex(state: VisibleIndex, event: SessionEvent): VisibleIndex {
  if (event.type === 'user/message' && event.data.source.kind === 'memory-index') {
    const source = event.data.source
    if (source.retired === true) return null
    return {
      projectId: source.projectId,
      entries: { ...source.entries },
      seqs: source.baseline === true || state === null ? [event.seq] : [...state.seqs, event.seq],
    }
  }
  if (state === null) return state
  const range = surfaceRange(event)
  if (range !== undefined && state.seqs.some(seq => seq >= range.startSeq && seq <= range.endSeq)) return null
  return state
}

/**
 * Mount the memory service.
 * @param ctx - Host context.
 * @param config - plugin configuration.
 */
export function apply(ctx: Context, config: Config): void {
  ctx.plugin(MemoryService, config)
}

export const inject = ['sessionProjections']
