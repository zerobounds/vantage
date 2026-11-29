/**
 * Browser-safe memory vocabulary: the note records the Host stores under
 * `$DSH_HOME/memory` and serves to the Web client through the `memory` Remote
 * namespace. Types only, so a browser plugin can import it without Host values.
 * @module @deepseek-ai/dsh-memory/types
 */

/** Which memory a note belongs to: the user's own (every project) or one workspace's. */
export type NoteScope = 'personal' | 'project'

/** One note as an index or list shows it: everything except the body. */
export interface NoteSummary {
  /** File-name id, unique within its scope: lowercase letters, digits and dashes. */
  readonly id: string
  readonly scope: NoteScope
  /** Project id for a project note; null for a personal note. */
  readonly projectId: string | null
  readonly title: string
  /** One line for the index; the body's first line when the note has none of its own. */
  readonly summary: string
  readonly tags: readonly string[]
  /** ISO creation time. */
  readonly created: string
  /** ISO time of the last change. */
  readonly updated: string
  /** UTF-8 size of the note file. */
  readonly bytes: number
}

/** One complete note. */
export interface NoteView extends NoteSummary {
  /** Markdown body. */
  readonly body: string
}

/** One project's notes, for the Notes page. */
export interface MemoryProjectView {
  /** Stable id: the project directory's name and a hash of its path. */
  readonly id: string
  /** Absolute project directory the notes belong to. */
  readonly path: string
  readonly notes: readonly NoteSummary[]
}

/** Everything the Notes page shows. */
export interface MemoryOverview {
  /** Whether the agent gets the note tools and the note index. */
  readonly enabled: boolean
  /** Whether the agent saves notes without asking first. */
  readonly autoSave: boolean
  /** Where the notes live, with the home directory shortened to `~`. */
  readonly location: string
  readonly maxNoteBytes: number
  readonly maxNotesPerScope: number
  readonly personal: readonly NoteSummary[]
  readonly projects: readonly MemoryProjectView[]
}

/** Addresses one scope from the Notes page. */
export interface MemoryScopeRef {
  readonly scope: NoteScope
  /** Required for a project note: an existing project's id. */
  readonly projectId?: string | null
  /** Instead of `projectId`, a project directory whose notes to use (created when it has none yet). */
  readonly projectPath?: string | null
}

/** A note save from the Notes page. */
export interface MemoryWriteRequest extends MemoryScopeRef {
  /** Existing note to replace; omitted creates a new note. */
  readonly id?: string | null
  readonly title: string
  readonly body: string
  readonly tags?: readonly string[]
  readonly summary?: string | null
}

/** A Notes page action's outcome; failures carry a sentence for the page. */
export type MemoryResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: string; readonly code: string }
