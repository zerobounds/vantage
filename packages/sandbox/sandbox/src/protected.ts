/**
 * The paths every confining dialect treats specially, whatever the mode:
 * credential files no confined process or model-facing read may see, and the
 * workspace entries that change what the Harness, git, or the next session
 * runs or obeys, which `workspace-write` keeps read-only. Each enforcement
 * dialect (bwrap, Landlock, Seatbelt, the filesystem fence, the read tools)
 * derives its rules here so they cannot drift apart.
 *
 * @module dsh-sandbox/protected
 */

import { readdirSync } from 'node:fs'
import { basename, join, relative, sep } from 'node:path'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { canonicalPath } from './roots.ts'

/** The credential store's file name wherever a store keeps one. */
export const CREDENTIALS_FILE_NAME = '.credentials.yaml'

/**
 * The Harness-home files that hold secrets: the managed credential store (API
 * keys, sign-in grants) and the home `.env`, which may carry
 * `ZEROBOUNDS_API_KEY` and provider keys.
 * @param home - the Harness home; defaults to the resolved `$DSH_HOME`.
 * @returns the canonical paths, whether or not they exist yet.
 */
export function credentialPaths(home: string = resolveDshHome()): string[] {
  const root = canonicalPath(home)
  return [join(root, CREDENTIALS_FILE_NAME), join(root, '.env')]
}

/**
 * The canonical Harness home, the directory {@link credentialPaths} lives in.
 * @param home - the Harness home; defaults to the resolved `$DSH_HOME`.
 * @returns the canonical path.
 */
export function harnessHome(home: string = resolveDshHome()): string {
  return canonicalPath(home)
}

/**
 * Whether a model-facing read must refuse a path: a credential store file
 * anywhere, or one of the Harness home's {@link credentialPaths}.
 * @param path - a canonical (symlink-resolved) absolute path.
 * @param home - the Harness home; defaults to the resolved `$DSH_HOME`.
 * @returns true when the path holds credentials.
 */
export function isCredentialPath(path: string, home: string = resolveDshHome()): boolean {
  return basename(path) === CREDENTIALS_FILE_NAME || credentialPaths(home).includes(path)
}

/**
 * Workspace entries that run code or steer the agent: git hooks and config
 * (`core.hooksPath`, `core.fsmonitor`), the project's Harness and skill
 * directories, and the instruction files. `.env*` files in the root are
 * protected as well (see {@link isProtectedWorkspacePath}).
 */
export const PROTECTED_WORKSPACE_ENTRIES: readonly string[] = [
  '.git/hooks', '.git/config', '.dsh', '.agents/skills', 'AGENTS.md', 'CLAUDE.md', 'AGENTS.local.md', 'CLAUDE.local.md',
]

/** Instruction file names protected at any depth of a writable root. */
const INSTRUCTION_FILES = new Set(['AGENTS.md', 'CLAUDE.md', 'AGENTS.local.md', 'CLAUDE.local.md'])

/**
 * Whether `workspace-write` must refuse to modify a path under one of its
 * writable roots: a {@link PROTECTED_WORKSPACE_ENTRIES} entry or anything
 * beneath it, a `.env*` file or the `.git` entry itself in the root, or an
 * instruction file at any depth.
 * @param path - the canonical absolute target.
 * @param roots - the canonical workspace-owned writable roots.
 * @returns true when the target is protected.
 */
export function isProtectedWorkspacePath(path: string, roots: readonly string[]): boolean {
  for (const root of roots) {
    const rel = relative(root, path)
    if (rel === '' || rel.startsWith('..') || rel.startsWith(sep)) continue
    const parts = rel.split(sep)
    const [first = ''] = parts
    // A `.git` file (a worktree's gitdir pointer) decides where git finds its hooks and config.
    if (parts.length === 1 && (first.startsWith('.env') || first === '.git')) return true
    if (INSTRUCTION_FILES.has(parts.at(-1) ?? '')) return true
    for (const entry of PROTECTED_WORKSPACE_ENTRIES) {
      const entryParts = entry.split('/')
      if (entryParts.every((part, index) => parts[index] === part)) return true
    }
  }
  return false
}

/**
 * The existing protected entries of one writable root, for dialects that can
 * only overlay what exists (bwrap read-only binds): the
 * {@link PROTECTED_WORKSPACE_ENTRIES} that exist, the root's `.env*` files,
 * and a `.git` that is a file.
 * Instruction files below the root are not listed; the filesystem fence
 * protects them at any depth.
 * @param root - a canonical writable root.
 * @returns the existing absolute paths.
 */
export function existingProtectedEntries(root: string): string[] {
  let names: string[]
  try {
    names = readdirSync(root)
  } catch {
    // An unreadable or missing root has nothing to overlay; the runner reports the root itself.
    return []
  }
  const present = new Set(names)
  const found: string[] = names.filter(name => name.startsWith('.env')).map(name => join(root, name))
  for (const entry of PROTECTED_WORKSPACE_ENTRIES) {
    const [first = '', ...rest] = entry.split('/')
    if (!present.has(first)) continue
    if (rest.length === 0) { found.push(join(root, entry)); continue }
    let children: string[]
    try {
      children = readdirSync(join(root, first))
    } catch {
      // A `.git` file (a worktree's gitdir pointer) is protected whole; another file has no nested entry.
      if (first === '.git' && !found.includes(join(root, '.git'))) found.push(join(root, '.git'))
      continue
    }
    if (children.includes(rest.join('/'))) found.push(join(root, entry))
  }
  return found
}
