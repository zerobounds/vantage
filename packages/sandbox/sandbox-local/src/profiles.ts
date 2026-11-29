/**
 * Internal platform-profile builders for the local sandbox provider.
 *
 * @module @deepseek-ai/dsh-sandbox-local/profiles
 */

import { existsSync, readdirSync } from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'
import { grantArgs as landlockGrantArgs } from '@deepseek-ai/node-addon-system/landlock-run'
import { credentialPaths, existingProtectedEntries, harnessHome, workspaceWritableRoots, writableRoots } from '@deepseek-ai/dsh-sandbox'
import type { SandboxPolicy } from '@deepseek-ai/dsh-sandbox'

/**
 * Facts every profile builder honors besides the per-call file policy: the
 * Harness home whose credential files no confined process may read, and
 * whether confined processes get their own network namespace (no network).
 */
export interface ProfileOptions {
  /** The Harness home; its {@link credentialPaths} are hidden. */
  readonly home: string
  /** Whether confined processes run without network access. */
  readonly isolateNetwork: boolean
}

/** The production facts: the resolved `$DSH_HOME`, network isolated. */
export function defaultProfileOptions(): ProfileOptions {
  return { home: harnessHome(), isolateNetwork: true }
}

/** Whether `path` is `root` or lies beneath it (both canonical). */
function within(path: string, root: string): boolean {
  const rel = relative(root, path)
  return rel === '' || (!rel.startsWith('..') && !rel.startsWith(sep))
}

/**
 * Build the bwrap profile arguments for one file-effect policy. The Harness
 * home is replaced by an empty tmpfs into which every entry except the
 * credential files is bound back read-only, so a credential file written
 * later (an atomic rename) never appears inside; writable roots inside the
 * home are bound again after it. In `workspace-write`, each writable root's
 * existing protected entries are bound read-only over the writable bind.
 * @param policy - file-effect policy to express as bwrap mounts.
 * @param options - the hidden home and network isolation.
 * @returns profile arguments before the trailing separator and command argv.
 */
export function bwrapProfileArgs(policy: SandboxPolicy, options: ProfileOptions = defaultProfileOptions()): string[] {
  const args = ['--ro-bind', '/', '/', '--dev', '/dev', '--unshare-pid', '--proc', '/proc', '--die-with-parent']
  if (options.isolateNetwork) args.push('--unshare-net')
  const roots = policy.mode === 'workspace-write' ? workspaceWritableRoots(policy) : []
  if (policy.mode === 'workspace-write') {
    args.push('--tmpfs', '/tmp')
    for (const root of roots) args.push('--bind', root, root)
  }
  const home = options.home
  if (home !== '/' && existsSync(home)) {
    const hidden = new Set(credentialPaths(home))
    args.push('--tmpfs', home)
    let entries: string[] = []
    try {
      entries = readdirSync(home)
    } catch {
      // An unreadable home stays an empty tmpfs: nothing in it is visible.
      entries = []
    }
    for (const name of entries) {
      const path = join(home, name)
      if (!hidden.has(path)) args.push('--ro-bind', path, path)
    }
    for (const root of roots) if (within(root, home)) args.push('--bind', root, root)
  }
  for (const root of roots) {
    for (const path of existingProtectedEntries(root)) args.push('--ro-bind', path, path)
  }
  return args
}

/**
 * Cover `root` with grant roots that leave out `excluded` and every path
 * beneath it: the siblings along the way to each excluded path are granted,
 * the directories on that way are not (Landlock grants whole hierarchies and
 * cannot subtract).
 * @param root - a canonical directory to grant.
 * @param excluded - canonical paths inside `root` to leave out.
 * @returns the grant roots.
 */
function grantsExcluding(root: string, excluded: readonly string[]): string[] {
  const inside = excluded.filter(path => path !== root && within(path, root))
  if (excluded.includes(root)) return []
  if (inside.length === 0) return [root]
  let names: string[]
  try {
    names = readdirSync(root)
  } catch {
    // An unreadable directory cannot be split; granting none of it keeps the exclusion.
    return []
  }
  return names.flatMap(name => grantsExcluding(join(root, name), inside))
}

/**
 * Build the Landlock launcher grants for one file-effect policy. Reads cover
 * `/` except the Harness home's credential files (the directories leading to
 * them lose directory listing, since Landlock grants cannot subtract). Network
 * and the protected workspace entries are outside what the launcher governs.
 * @param policy - file-effect policy to express as Landlock allow-list grants.
 * @param options - the hidden home.
 * @returns launcher grant arguments before the trailing separator and command argv.
 */
export function landlockProfileArgs(policy: SandboxPolicy, options: ProfileOptions = defaultProfileOptions()): string[] {
  const hidden = existsSync(options.home) ? credentialPaths(options.home).filter(path => existsSync(path) || existsSync(dirname(path))) : []
  const readWrite = ['/dev/null']
  if (policy.mode === 'workspace-write') {
    readWrite.push('/tmp', ...workspaceWritableRoots(policy).flatMap(root => grantsExcluding(root, hidden)))
  }
  return landlockGrantArgs({ readOnly: grantsExcluding('/', hidden), readWrite })
}

/** Quote one path as an SBPL string literal. */
function sbplString(path: string): string {
  return `"${path.replaceAll('\\', String.raw`\\`).replaceAll('"', String.raw`\"`)}"`
}

/**
 * Build the sandbox-exec arguments and SBPL profile for one policy. The
 * workspace-owned writable roots (workspace plus explicit extra directories)
 * come from the shared {@link writableRoots} helper (canonical, deduplicated)
 * so the Seatbelt grant and the in-process fs fence
 * (`@deepseek-ai/dsh-fs-sandbox`) can never drift apart; the helper adds the
 * documented Seatbelt temp areas.
 * @param policy - file-effect policy to express as an SBPL profile.
 * @returns sandbox-exec arguments before the trailing separator and command argv.
 */
export function seatbeltProfileArgs(policy: SandboxPolicy, options: ProfileOptions = defaultProfileOptions()): string[] {
  const forms = ['(version 1)', '(allow default)', '(deny file-write*)', `(allow file-write* (literal ${sbplString('/dev/null')}))`]
  const roots = writableRoots(policy)
  if (roots.length > 0) {
    forms.push(`(allow file-write* ${roots.map(root => `(subpath ${sbplString(root)})`).join(' ')})`)
  }
  // Later rules win: the protected workspace entries stay read-only and the credential files unreadable.
  const workspaceRoots = workspaceWritableRoots(policy)
  if (workspaceRoots.length > 0) {
    const protectedFilters = workspaceRoots.flatMap(root => [
      ...['.git/hooks', '.git/config', '.dsh', '.agents/skills'].map(entry => `(subpath ${sbplString(join(root, entry))})`),
      `(literal ${sbplString(join(root, '.git'))})`,
      `(regex ${sbplRegex(`^${escapeRegex(root)}/\\.env[^/]*$`)})`,
      `(regex ${sbplRegex(`^${escapeRegex(root)}/(.*/)?(AGENTS|CLAUDE)(\\.local)?\\.md$`)})`,
    ])
    forms.push(`(deny file-write* ${protectedFilters.join(' ')})`)
  }
  forms.push(`(deny file-read* ${credentialPaths(options.home).map(path => `(literal ${sbplString(path)})`).join(' ')})`)
  if (options.isolateNetwork) forms.push('(deny network-outbound (remote ip))', '(deny network-bind (local ip))')
  return ['-p', forms.join(' ')]
}

/** Escape a path for an SBPL (POSIX extended) regular expression. */
function escapeRegex(path: string): string {
  return path.replace(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`)
}

/** Quote an SBPL regex literal: `#"..."`. */
function sbplRegex(pattern: string): string {
  return `#"${pattern.replaceAll('"', String.raw`\"`)}"`
}
