/**
 * Project identity for project-scoped notes: the workspace's project root (the
 * nearest ancestor holding `.git`, else the directory itself, symlinks
 * resolved) and a stable id derived from that path. Notes are keyed by the id
 * under `$DSH_HOME`, never stored in the workspace, so a cloned repository
 * cannot bring notes with it.
 * @module @deepseek-ai/dsh-memory/project
 */

import { createHash } from 'node:crypto'
import { realpath, stat } from 'node:fs/promises'
import { basename, dirname, resolve } from 'node:path'

/** One workspace's note scope. */
export interface ProjectRef {
  /** `<directory-name>-<12 hex of the path's SHA-256>`. */
  readonly id: string
  /** Absolute project root. */
  readonly path: string
}

/** Project ids as {@link projectIdOf} makes them; also the only accepted id spelling. */
export const PROJECT_ID = /^[a-z0-9][a-z0-9-]{0,48}-[0-9a-f]{12}$/u

/**
 * Lowercase dash-separated form of a name.
 * @param text - any text.
 * @param max - longest result.
 * @returns letters and digits joined by single dashes; may be empty.
 */
export function slugify(text: string, max: number): string {
  const slug = text.normalize('NFKD').replace(/[̀-ͯ]/gu, '').toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-').replace(/^-+|-+$/gu, '')
  return slug.slice(0, max).replace(/-+$/u, '')
}

/**
 * The id of a project root.
 * @param root - absolute, symlink-resolved project root.
 * @returns a stable id.
 */
export function projectIdOf(root: string): string {
  const hash = createHash('sha256').update(root).digest('hex').slice(0, 12)
  return `${slugify(basename(root), 36) || 'project'}-${hash}`
}

async function isPresent(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch (_absent) {
    return false
  }
}

/**
 * Find the project a working directory belongs to.
 * @param cwd - absolute working directory.
 * @returns the project; a directory this Host cannot see (a remote workspace) is its own root.
 */
export async function projectOf(cwd: string): Promise<ProjectRef> {
  let start = resolve(cwd)
  try {
    start = await realpath(start)
  } catch (_unresolvable) {
    return { id: projectIdOf(start), path: start }
  }
  for (let dir = start; ; dir = dirname(dir)) {
    if (await isPresent(resolve(dir, '.git'))) return { id: projectIdOf(dir), path: dir }
    if (dirname(dir) === dir) break
  }
  return { id: projectIdOf(start), path: start }
}
