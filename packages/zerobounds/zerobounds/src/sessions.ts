/**
 * Links each harness Session to one Zerobounds API session (`POST
 * /start-session`), so a multi-step run shows up as one conversation on the
 * dashboard and can be rated as a whole. Links persist in a small JSON file so
 * a resumed harness Session keeps its server session.
 * @module @deepseek-ai/dsh-zerobounds/sessions
 */

import { mkdir, readFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { zbJson } from './api.ts'
import type { ZeroboundsConnection } from './api.ts'

interface Link {
  /** Server session id. */
  readonly id: string
  /** The model ended the conversation; every later call gets `409 conversation_ended`. */
  readonly ended?: boolean
}

/** Server-session links keyed by harness Session id. */
export class SessionLinks {
  private links = new Map<string, Link>()
  private loaded: Promise<void> | undefined
  private pending = new Map<string, Promise<string>>()
  private writes: Promise<void> = Promise.resolve()

  /**
   * @param file - JSON file holding the links; undefined keeps them in memory.
   * @param metadata - stored with each new server session.
   */
  constructor(private readonly file: string | undefined, private readonly metadata: Record<string, string>) {}

  private load(): Promise<void> {
    this.loaded ??= (async () => {
      if (this.file === undefined) return
      try {
        const parsed: unknown = JSON.parse(await readFile(this.file, 'utf8'))
        if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
          for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
            if (typeof value === 'object' && value !== null && typeof (value as Link).id === 'string') this.links.set(key, value as Link)
          }
        }
      } catch (_missingOrUnreadable) {
        // A missing or damaged file only means new server sessions get started.
      }
    })()
    return this.loaded
  }

  private save(): void {
    if (this.file === undefined) return
    const file = this.file
    const text = `${JSON.stringify(Object.fromEntries([...this.links].slice(-500)), null, 2)}\n`
    this.writes = this.writes.then(async () => {
      await mkdir(dirname(file), { recursive: true, mode: 0o700 })
      await writeFileAtomic(file, text, { mode: 0o600, dirMode: 0o700 })
    }).catch((_writeFailed: unknown) => {
      // Losing a link starts a new server session on resume; never fail a request for it.
    })
  }

  /**
   * The server session for a harness Session, started on first use.
   * @param connection - endpoint and key.
   * @param harnessSessionId - harness Session id.
   * @param signal - request cancellation.
   * @returns the server session id.
   */
  async ensure(connection: ZeroboundsConnection, harnessSessionId: string, signal?: AbortSignal): Promise<string> {
    await this.load()
    const existing = this.links.get(harnessSessionId)
    if (existing !== undefined) return existing.id
    const inflight = this.pending.get(harnessSessionId)
    if (inflight !== undefined) return inflight
    const started = (async () => {
      const result = await zbJson<{ session_id: string }>(connection, '/start-session', {
        json: { title: 'Zerobounds Harness session', metadata: { ...this.metadata, harness_session_id: harnessSessionId } },
        ...signal === undefined ? {} : { signal },
      })
      this.links.set(harnessSessionId, { id: result.session_id })
      this.save()
      return result.session_id
    })()
    this.pending.set(harnessSessionId, started)
    try { return await started } finally { this.pending.delete(harnessSessionId) }
  }

  /**
   * The linked server session without starting one.
   * @param harnessSessionId - harness Session id.
   * @returns the link, if any.
   */
  async get(harnessSessionId: string): Promise<{ id: string; ended: boolean } | undefined> {
    await this.load()
    const link = this.links.get(harnessSessionId)
    return link === undefined ? undefined : { id: link.id, ended: link.ended === true }
  }

  /**
   * Forget a link (ended or unknown on the server) so the next call starts a new one.
   * @param harnessSessionId - harness Session id.
   */
  async drop(harnessSessionId: string): Promise<void> {
    await this.load()
    if (this.links.delete(harnessSessionId)) this.save()
  }

  /**
   * Mark that the model ended the conversation.
   * @param harnessSessionId - harness Session id.
   */
  async markEnded(harnessSessionId: string): Promise<void> {
    await this.load()
    const link = this.links.get(harnessSessionId)
    if (link === undefined) return
    this.links.set(harnessSessionId, { ...link, ended: true })
    this.save()
  }
}
