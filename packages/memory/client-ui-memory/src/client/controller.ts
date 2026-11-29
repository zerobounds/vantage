/**
 * Browser-side state of Settings > Memory: the Host's note overview and the
 * note actions. Every value comes from the Host's `memory` Remote namespace;
 * the two switches are the `memory` settings entry, written through the shared
 * configuration form.
 */
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type {
  MemoryOverview, MemoryResult, MemoryScopeRef, MemoryWriteRequest, NoteSummary, NoteView,
} from '@deepseek-ai/dsh-memory/types'

/** A Remote call's envelope. */
export type RemoteResult<T> = { ok: true; value: T } | { ok: false; error: unknown }

/** The `memory` Remote namespace, as far as this plugin uses it. */
export interface MemoryRemote {
  overview(): Promise<RemoteResult<MemoryOverview>>
  readNote(ref: MemoryScopeRef, id: string): Promise<RemoteResult<MemoryResult<NoteView>>>
  saveNote(request: MemoryWriteRequest): Promise<RemoteResult<MemoryResult<NoteView>>>
  deleteNote(ref: MemoryScopeRef, id: string): Promise<RemoteResult<MemoryResult<NoteSummary>>>
}

/** The settings entry the switches write. */
export interface MemorySettings {
  enabled?: boolean
  autoSave?: boolean
}

/** What the Notes list shows. */
export interface MemoryOverviewState {
  readonly overview: MemoryOverview | null
  /** The last read failed; the list keeps the previous overview. */
  readonly failed: boolean
}

function message(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'object' && error !== null && 'message' in error && typeof error.message === 'string') return error.message
  return String(error)
}

/** The scope reference of a listed note. */
export function refOf(note: Pick<NoteSummary, 'scope' | 'projectId'>): MemoryScopeRef {
  return note.scope === 'personal' ? { scope: 'personal' } : { scope: 'project', projectId: note.projectId }
}

/** Note list state and actions shared by the Notes page and its editor. */
export class MemoryController {
  readonly state = createSnapshotStore<MemoryOverviewState>({ overview: null, failed: false })
  private reading: Promise<void> | undefined

  /** @param remote - the `memory` Remote namespace. */
  constructor(private readonly remote: MemoryRemote) {}

  /**
   * Re-read the overview; concurrent calls share one read.
   * @returns when the read settled.
   */
  refresh(): Promise<void> {
    this.reading ??= (async () => {
      try {
        const result = await this.remote.overview()
        const previous = this.state.getSnapshot().overview
        this.state.set(result.ok ? { overview: result.value, failed: false } : { overview: previous, failed: true })
      } catch (_transport) {
        this.state.set({ overview: this.state.getSnapshot().overview, failed: true })
      }
    })().finally(() => { this.reading = undefined })
    return this.reading
  }

  /**
   * Read one note in full.
   * @param note - the listed note.
   * @returns the note, or an error sentence.
   */
  async read(note: Pick<NoteSummary, 'scope' | 'projectId' | 'id'>): Promise<{ note: NoteView } | { error: string }> {
    try {
      const result = await this.remote.readNote(refOf(note), note.id)
      if (!result.ok) return { error: message(result.error) }
      return result.value.ok ? { note: result.value.value } : { error: result.value.error }
    } catch (error) {
      return { error: message(error) }
    }
  }

  /**
   * Save a note, then refresh the list.
   * @param request - the note and its scope.
   * @returns the saved note, or an error sentence.
   */
  async save(request: MemoryWriteRequest): Promise<{ note: NoteView } | { error: string }> {
    try {
      const result = await this.remote.saveNote(request)
      if (!result.ok) return { error: message(result.error) }
      if (!result.value.ok) return { error: result.value.error }
      await this.refresh()
      return { note: result.value.value }
    } catch (error) {
      return { error: message(error) }
    }
  }

  /**
   * Delete a note, then refresh the list.
   * @param note - the listed note.
   * @returns null, or an error sentence.
   */
  async remove(note: Pick<NoteSummary, 'scope' | 'projectId' | 'id'>): Promise<string | null> {
    try {
      const result = await this.remote.deleteNote(refOf(note), note.id)
      if (!result.ok) return message(result.error)
      if (!result.value.ok) return result.value.error
      await this.refresh()
      return null
    } catch (error) {
      return message(error)
    }
  }
}
