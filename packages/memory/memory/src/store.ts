/**
 * Note files under one memory root: `personal/<id>.md` and
 * `projects/<project-id>/<id>.md`, each project directory also holding
 * `project.json` with the directory it belongs to. Directories are created
 * 0700 and files 0600; every change runs under the scope's writer lock and
 * commits with an atomic rename, so readers never see a half-written note and
 * two writers never lose each other's notes.
 * @module @deepseek-ai/dsh-memory/store
 */

import { chmod, lstat, mkdir, readdir, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { HarnessError } from '@deepseek-ai/dsh-error'
import { firstLine, parseNote, serializeNote, type NoteFields } from './front-matter.ts'
import { PROJECT_ID, slugify, type ProjectRef } from './project.ts'
import { describeSecrets, findSecrets } from './secrets.ts'
import type { NoteScope, NoteSummary, NoteView } from './types.ts'

/** Stable failure codes of note operations. */
export type MemoryErrorCode =
  | 'MEMORY_INVALID'
  | 'MEMORY_NOT_FOUND'
  | 'MEMORY_NOTE_TOO_LARGE'
  | 'MEMORY_SCOPE_FULL'
  | 'MEMORY_SECRET'
  | 'MEMORY_NO_PROJECT'
  | 'MEMORY_DISABLED'

/** An expected note-operation failure with an actionable message. */
export class MemoryError extends HarnessError {
  declare readonly code: MemoryErrorCode
}

/** Note ids as the store makes them; also the only accepted id spelling, so an id never names another path. */
export const NOTE_ID = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/u

const NOTE_SUFFIX = '.md'
const PROJECT_FILE = 'project.json'
const DIR_MODE = 0o700
const FILE_MODE = 0o600
const MAX_TITLE = 120
const MAX_SUMMARY = 200
const MAX_TAGS = 12
const MAX_TAG = 40

/** Limits of one store. */
export interface NoteStoreLimits {
  /** Largest note file in UTF-8 bytes. */
  readonly maxNoteBytes: number
  /** Most notes in one scope. */
  readonly maxNotesPerScope: number
}

/** Where a note lives: personal, or one project. */
export type ScopeTarget = { readonly scope: 'personal' } | { readonly scope: 'project'; readonly project: ProjectRef }

/** A note save. */
export interface NoteWrite {
  /** Note to replace; omitted updates the note with the same title or creates one. */
  readonly id?: string | undefined
  readonly title: string
  readonly body: string
  readonly tags?: readonly string[] | undefined
  /** One-line index summary; null uses the body's first line, omitted keeps the replaced note's. */
  readonly summary?: string | null | undefined
}

/** What a save did. */
export interface NoteWriteOutcome {
  readonly note: NoteView
  readonly action: 'created' | 'updated'
  /** Notes in the scope after the save. */
  readonly count: number
}

interface CachedScope {
  readonly signature: string
  readonly notes: readonly NoteView[]
}

function invalid(message: string): MemoryError {
  return new MemoryError(message, 'MEMORY_INVALID')
}

function oneLine(text: string): string {
  // Control characters would let a hand-edited title break out of its index line.
  return text.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/gu, ' ').replace(/\s+/gu, ' ').trim()
}

function normalizeTags(tags: readonly string[]): string[] {
  const out: string[] = []
  for (const raw of tags) {
    const tag = oneLine(raw).replace(/^#/u, '').toLowerCase()
    if (tag === '') continue
    if (tag.length > MAX_TAG) throw invalid(`Tag "${tag.slice(0, MAX_TAG)}…" is longer than ${MAX_TAG} characters.`)
    if (!out.includes(tag)) out.push(tag)
  }
  if (out.length > MAX_TAGS) throw invalid(`A note can have at most ${MAX_TAGS} tags; this one has ${out.length}.`)
  return out
}

function checkSecrets(write: { title: string; summary: string | null; tags: readonly string[]; body: string }): void {
  for (const [field, text] of [['title', write.title], ['summary', write.summary ?? ''], ['tags', write.tags.join('\n')], ['body', write.body]] as const) {
    const findings = findSecrets(text)
    if (findings.length > 0) {
      throw new MemoryError(
        `Not saved: the note contains what looks like a secret (${describeSecrets(findings, field)}). `
        + 'Notes are plain files that later sessions read, so they must never hold keys, tokens, passwords or private keys. '
        + 'Remove the secret (describe where it is kept instead, e.g. "the key is in .env as API_KEY") and save again.',
        'MEMORY_SECRET',
      )
    }
  }
}

function byteLength(text: string): number {
  return Buffer.byteLength(text, 'utf8')
}

function isNoteFile(name: string): boolean {
  return name.endsWith(NOTE_SUFFIX) && NOTE_ID.test(name.slice(0, -NOTE_SUFFIX.length))
}

/** Note files of one memory root. */
export class NoteStore {
  private readonly cache = new Map<string, CachedScope>()
  /** The summary each listed note's file states, null when it states none (the index uses the first line). */
  private readonly ownSummaries = new WeakMap<NoteView, string | null>()
  private changes = 0

  /**
   * @param root - the memory root, `$DSH_HOME/memory`.
   * @param limits - per-note and per-scope limits.
   */
  constructor(readonly root: string, private readonly limits: () => NoteStoreLimits) {}

  /** Monotonic count of saves and deletions made through this store. */
  get revision(): number {
    return this.changes
  }

  /**
   * The directory of one scope.
   * @param target - personal, or a project.
   * @returns its absolute path.
   */
  dirOf(target: ScopeTarget): string {
    if (target.scope === 'personal') return join(this.root, 'personal')
    if (!PROJECT_ID.test(target.project.id)) throw invalid(`"${target.project.id}" is not a project id.`)
    return join(this.root, 'projects', target.project.id)
  }

  private async ensureDir(target: ScopeTarget): Promise<string> {
    const dir = this.dirOf(target)
    for (const path of [this.root, ...target.scope === 'project' ? [join(this.root, 'projects')] : [], dir]) {
      await mkdir(path, { recursive: true, mode: DIR_MODE })
      const info = await lstat(path)
      if (!info.isDirectory()) throw new MemoryError(`${path} is not a directory, so notes can't be saved there.`, 'MEMORY_INVALID')
      // A directory made by an earlier release or by hand may be wider; notes are private.
      if (process.platform !== 'win32' && (info.mode & 0o077) !== 0) await chmod(path, DIR_MODE)
    }
    if (target.scope === 'project') {
      const file = join(dir, PROJECT_FILE)
      const content = `${JSON.stringify({ path: target.project.path }, null, 2)}\n`
      let current: string | undefined
      try { current = await readFile(file, 'utf8') } catch (_absent) { current = undefined }
      if (current !== content) await writeFileAtomic(file, content, { mode: FILE_MODE, dirMode: DIR_MODE })
    }
    return dir
  }

  private async signature(dir: string): Promise<{ signature: string; files: string[] } | null> {
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    }
    const files = entries.filter(entry => entry.isFile() && isNoteFile(entry.name)).map(entry => entry.name).sort()
    const parts: string[] = []
    for (const name of files) {
      try {
        const info = await lstat(join(dir, name))
        parts.push(`${name}:${info.size}:${info.mtimeMs}`)
      } catch (_vanished) {
        parts.push(`${name}:gone`)
      }
    }
    return { signature: parts.join('|'), files }
  }

  /**
   * Every note of one scope, newest change first. Unreadable files are skipped;
   * results are cached until a file in the scope changes.
   * @param target - personal, or a project.
   * @returns the notes with bodies.
   */
  async list(target: ScopeTarget): Promise<readonly NoteView[]> {
    const dir = this.dirOf(target)
    const state = await this.signature(dir)
    if (state === null) return []
    const cached = this.cache.get(dir)
    if (cached?.signature === state.signature) return cached.notes
    const notes: NoteView[] = []
    // Hand-edited files may exceed the save limit; anything far larger is not a note.
    const readLimit = Math.max(this.limits().maxNoteBytes * 8, 65_536)
    for (const name of state.files) {
      const path = join(dir, name)
      try {
        const info = await lstat(path)
        if (!info.isFile() || info.size > readLimit) continue
        const text = await readFile(path, 'utf8')
        const id = name.slice(0, -NOTE_SUFFIX.length)
        notes.push(this.view(target, id, parseNote(text, id, info.mtime.toISOString()), byteLength(text)))
      } catch (_unreadable) {
        continue
      }
    }
    notes.sort((a, b) => b.updated.localeCompare(a.updated) || a.id.localeCompare(b.id))
    this.cache.set(dir, { signature: state.signature, notes })
    return notes
  }

  private view(target: ScopeTarget, id: string, fields: NoteFields, bytes: number): NoteView {
    const title = oneLine(fields.title).slice(0, MAX_TITLE) || id
    const view: NoteView = {
      id,
      scope: target.scope,
      projectId: target.scope === 'project' ? target.project.id : null,
      title,
      summary: oneLine(fields.summary ?? firstLine(fields.body)).slice(0, MAX_SUMMARY),
      tags: fields.tags.map(tag => oneLine(tag)).filter(tag => tag !== ''),
      created: fields.created,
      updated: fields.updated,
      bytes,
      body: fields.body,
    }
    this.ownSummaries.set(view, fields.summary)
    return view
  }

  /**
   * One note.
   * @param target - personal, or a project.
   * @param id - the note's id.
   * @returns the note, or undefined when the scope has none with that id.
   */
  async read(target: ScopeTarget, id: string): Promise<NoteView | undefined> {
    if (!NOTE_ID.test(id)) return undefined
    return (await this.list(target)).find(note => note.id === id)
  }

  /**
   * Save a note: replace the note `id` names, or the note with the same title,
   * or create one. Refuses secrets, oversized notes and a full scope.
   * @param target - personal, or a project.
   * @param write - the note.
   * @param now - the save's ISO time.
   * @returns the saved note and whether it was new.
   * @throws {MemoryError} for invalid input, a secret, a size or count limit, or an unknown `id`.
   */
  async write(target: ScopeTarget, write: NoteWrite, now: string = new Date().toISOString()): Promise<NoteWriteOutcome> {
    const title = oneLine(write.title)
    if (title === '') throw invalid('A note needs a title.')
    if (title.length > MAX_TITLE) throw invalid(`The title is ${title.length} characters; keep it under ${MAX_TITLE}.`)
    const body = write.body.replaceAll('\r\n', '\n').replace(/\s+$/u, '')
    if (body.trim() === '') throw invalid('A note needs a body.')
    const given = write.summary === undefined || write.summary === null ? null : oneLine(write.summary) || null
    if (given !== null && given.length > MAX_SUMMARY) throw invalid(`The summary is ${given.length} characters; keep it under ${MAX_SUMMARY}.`)
    const tags = normalizeTags(write.tags ?? [])
    if (write.id !== undefined && !NOTE_ID.test(write.id)) throw invalid(`"${write.id}" is not a note id (lowercase letters, digits and dashes).`)
    checkSecrets({ title, summary: given, tags, body })
    const { maxNoteBytes, maxNotesPerScope } = this.limits()
    const dir = await this.ensureDir(target)
    return withFileLock(join(dir, '.notes'), async () => {
      this.cache.delete(dir)
      const notes = await this.list(target)
      const existing = write.id !== undefined
        ? notes.find(note => note.id === write.id)
        : notes.find(note => note.title.toLowerCase() === title.toLowerCase())
      if (write.id !== undefined && existing === undefined) {
        throw new MemoryError(`There is no ${target.scope} note with id "${write.id}". Leave out the id to create a new note.`, 'MEMORY_NOT_FOUND')
      }
      if (existing === undefined && notes.length >= maxNotesPerScope) {
        throw new MemoryError(
          `Not saved: ${target.scope === 'personal' ? 'personal memory' : 'this project\'s memory'} already has ${notes.length} notes, the limit is ${maxNotesPerScope}. `
          + 'Update or delete an existing note instead (note_list shows them).',
          'MEMORY_SCOPE_FULL',
        )
      }
      const id = existing?.id ?? this.freshId(title, notes)
      // An omitted summary keeps the one the note's file states; null clears it.
      const summary = write.summary === undefined && existing !== undefined ? this.ownSummaries.get(existing) ?? null : given
      const fields: NoteFields = { title, summary, tags, created: existing?.created ?? now, updated: now, body }
      const content = serializeNote(fields)
      const bytes = byteLength(content)
      if (bytes > maxNoteBytes) {
        throw new MemoryError(
          `Not saved: the note is ${bytes} bytes, over the ${maxNoteBytes}-byte limit. Keep notes short — split the topic or keep only what a later session needs.`,
          'MEMORY_NOTE_TOO_LARGE',
        )
      }
      await writeFileAtomic(join(dir, `${id}${NOTE_SUFFIX}`), content, { mode: FILE_MODE, dirMode: DIR_MODE })
      this.cache.delete(dir)
      this.changes++
      const note = this.view(target, id, fields, bytes)
      return { note, action: existing === undefined ? 'created' : 'updated', count: notes.length + (existing === undefined ? 1 : 0) }
    })
  }

  private freshId(title: string, notes: readonly NoteView[]): string {
    const base = slugify(title, 56) || 'note'
    const taken = new Set(notes.map(note => note.id))
    if (!taken.has(base)) return base
    for (let n = 2; ; n++) {
      const id = `${base}-${n}`
      if (!taken.has(id)) return id
    }
  }

  /**
   * Delete a note.
   * @param target - personal, or a project.
   * @param id - the note's id.
   * @returns the deleted note.
   * @throws {MemoryError} `MEMORY_NOT_FOUND` when the scope has no such note.
   */
  async delete(target: ScopeTarget, id: string): Promise<NoteView> {
    const missing = () => new MemoryError(`There is no ${target.scope} note with id "${id}".`, 'MEMORY_NOT_FOUND')
    if (!NOTE_ID.test(id)) throw missing()
    const dir = this.dirOf(target)
    const state = await this.signature(dir)
    if (state === null) throw missing()
    return withFileLock(join(dir, '.notes'), async () => {
      this.cache.delete(dir)
      const note = (await this.list(target)).find(entry => entry.id === id)
      if (note === undefined) throw missing()
      await rm(join(dir, `${id}${NOTE_SUFFIX}`), { force: true })
      this.cache.delete(dir)
      this.changes++
      return note
    })
  }

  /**
   * Every project that has a note directory.
   * @returns the projects with the directories they belong to, by path.
   */
  async projects(): Promise<ProjectRef[]> {
    let names: string[]
    try {
      names = (await readdir(join(this.root, 'projects'), { withFileTypes: true }))
        .filter(entry => entry.isDirectory() && PROJECT_ID.test(entry.name)).map(entry => entry.name)
    } catch (_noProjects) {
      return []
    }
    const projects: ProjectRef[] = []
    for (const id of names) {
      let path = ''
      try {
        const parsed: unknown = JSON.parse(await readFile(join(this.root, 'projects', id, PROJECT_FILE), 'utf8'))
        if (typeof parsed === 'object' && parsed !== null && 'path' in parsed && typeof parsed.path === 'string') path = parsed.path
      } catch (_noProjectFile) {
        path = ''
      }
      projects.push({ id, path })
    }
    return projects.sort((a, b) => a.path.localeCompare(b.path))
  }
}

/** Notes summarized for listing. */
export function summaryOf(note: NoteView): NoteSummary {
  const { body: _body, ...summary } = note
  return summary
}

export type { NoteScope }
