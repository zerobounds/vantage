/**
 * `zb login`, `zb logout` and `zb usage`: Zerobounds API-key management and a
 * usage readout that run without booting a profile. The key is stored as the
 * `ZEROBOUNDS_API_KEY` reference in `$DSH_HOME/.credentials.yaml` (mode 0600),
 * where every profile's credential store resolves it. The key is never printed.
 * @module @deepseek-ai/zb/account
 */

import { join } from 'node:path'
import { CREDENTIALS_FILENAME, parseCredentialsDocument, writeStoredRef } from '@deepseek-ai/dsh-credentials-local'
import { dshHomeDisplay, resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import {
  accountLabel, assertKeyOrigin, DEFAULT_BASE_URL, fetchAccount, keyOriginRef, llmErrorOf, normalizeBaseURL, revokeKey, signOutMessage,
  statusLine, usageReport, UsageState, zbJson, ZeroboundsApiError,
} from '@deepseek-ai/dsh-zerobounds'
import type { ZeroboundsAccount, ZeroboundsRevocation, ZeroboundsUsageSnapshot } from '@deepseek-ai/dsh-zerobounds'
import { readFile, stat } from 'node:fs/promises'
import { browserLogin, canOpenBrowser, deviceLogin, openWithSystemBrowser, type IssuedKey } from './login.ts'

const REF = 'ZEROBOUNDS_API_KEY'
const ORIGIN_REF = keyOriginRef(REF)

/** Account subcommands handled before profile parsing. */
export const ACCOUNT_COMMANDS = ['login', 'logout', 'usage'] as const

const HELP = `Usage:
  zb login [--device] [--base-url <url>]
                 sign in through your browser; --device (or SSH / no display) shows a code to enter at
                 chat.zerobounds.org/connect instead
  zb login --key [--key-stdin] [--no-verify]
                 paste an existing API key instead (prompts without echo; --key-stdin reads stdin)
  zb logout      revoke the stored key (keys from sign-in) and remove it from this computer
  zb usage [--json] [--base-url <url>]
                 show your 5-hour, weekly and per-key usage

Keys come from https://chat.zerobounds.org/keys and start with zbt_. ZEROBOUNDS_API_KEY in the
environment works too; a stored key takes precedence. ZEROBOUNDS_BASE_URL overrides the API root.`

function credentialsFile(): string {
  return join(resolveDshHome(), CREDENTIALS_FILENAME)
}

function option(args: readonly string[], name: string): string | undefined {
  const at = args.indexOf(name)
  return at >= 0 ? args[at + 1] : undefined
}

function baseURL(args: readonly string[]): string {
  return normalizeBaseURL(option(args, '--base-url') ?? process.env.ZEROBOUNDS_BASE_URL ?? DEFAULT_BASE_URL)
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks).toString('utf8')
}

/** Read one line from the terminal without echoing it. */
async function promptHidden(question: string): Promise<string> {
  const stdin = process.stdin
  process.stderr.write(question)
  stdin.setRawMode(true)
  stdin.resume()
  stdin.setEncoding('utf8')
  return new Promise((resolve, reject) => {
    let value = ''
    const done = (error?: Error) => {
      stdin.setRawMode(false)
      stdin.pause()
      stdin.removeListener('data', onData)
      process.stderr.write('\n')
      if (error) reject(error)
      else resolve(value)
    }
    const onData = (chunk: string) => {
      for (const char of chunk) {
        if (char === '\r' || char === '\n') return done()
        if (char === '\u0003') return done(new Error('cancelled'))
        if (char === '\u007f' || char === '\b') value = value.slice(0, -1)
        else if (char >= ' ') value += char
      }
    }
    stdin.on('data', onData)
  })
}

/**
 * The stored key and the origin recorded beside it. Like the credential store,
 * a file other users can read is ignored.
 */
async function storedKey(): Promise<{ key: string; origin: string | undefined } | undefined> {
  const file = credentialsFile()
  let text: string
  try {
    if (process.platform !== 'win32' && ((await stat(file)).mode & 0o077) !== 0) {
      process.stderr.write(`zb: ignoring ${file}: other users can read it; run chmod 600 on it\n`)
      return undefined
    }
    text = await readFile(file, 'utf8')
  } catch (_absent) { return undefined }
  const refs = parseCredentialsDocument(text, file).refs
  const key = refs.get(REF)?.trim()
  return key === undefined || key.length === 0 ? undefined : { key, origin: refs.get(ORIGIN_REF)?.trim() }
}

/**
 * The account behind a key (`GET /me`). Only keys from the browser or device
 * sign-in have one; pasted and environment keys answer 403, and any failure
 * reads as no account, so callers print nothing extra.
 */
async function accountOf(root: string, key: string): Promise<ZeroboundsAccount | null> {
  try {
    return await fetchAccount({ baseURL: root, apiKey: () => Promise.resolve(key) })
  } catch (_unavailable) {
    return null
  }
}

/** Store a key with the origin that issued it, which is the only origin it is ever sent to. */
async function save(key: string, root: string): Promise<boolean> {
  await writeStoredRef(credentialsFile(), ORIGIN_REF, new URL(root).origin)
  return writeStoredRef(credentialsFile(), REF, key)
}

async function pasteLogin(args: readonly string[]): Promise<number> {
  const raw = args.includes('--key-stdin')
    ? await readStdin()
    : process.stdin.isTTY ? await promptHidden('Zerobounds API key (input hidden): ') : await readStdin()
  const key = raw.trim()
  if (key.length === 0) { process.stderr.write('zb: no key given\n'); return 1 }
  if (/\s/u.test(key)) { process.stderr.write('zb: the key contains whitespace; paste only the key\n'); return 1 }
  if (!key.startsWith('zbt_')) process.stderr.write('zb: warning: Zerobounds keys start with zbt_; storing it anyway\n')
  const root = baseURL(args)
  if (!args.includes('--no-verify')) {
    try {
      await zbJson({ baseURL: root, apiKey: async () => key }, '/usage')
    } catch (error) {
      const auth = error instanceof ZeroboundsApiError && (error.status === 401 || error.status === 403)
      process.stderr.write(`zb: ${auth ? 'the key was refused' : 'could not check the key'}: ${llmErrorOf(error).message}\n`)
      if (auth) return 1
      process.stderr.write('zb: storing it anyway; rerun with --no-verify to skip this check\n')
    }
  }
  const replaced = await save(key, root)
  process.stdout.write(`${replaced ? 'Replaced' : 'Saved'} your Zerobounds API key in ${dshHomeDisplay(resolveDshHome())}/${CREDENTIALS_FILENAME} (mode 600).\n`)
  if (process.env[REF] !== undefined) process.stdout.write(`Note: ${REF} is also set in your environment; the stored key takes precedence.\n`)
  return 0
}

async function login(args: readonly string[]): Promise<number> {
  if (args.includes('--key') || args.includes('--key-stdin')) return pasteLogin(args)
  const root = baseURL(args)
  const io = {
    say: (line: string) => { process.stderr.write(`${line}\n`) },
    openBrowser: openWithSystemBrowser,
    sleep: (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms) }),
  }
  let key: IssuedKey | undefined
  try {
    if (!args.includes('--device') && canOpenBrowser()) key = await browserLogin(root, io)
    if (key === undefined) key = await deviceLogin(root, io)
  } catch (error) {
    process.stderr.write(`zb: ${error instanceof Error ? error.message : String(error)}\n`)
    return 1
  }
  const replaced = await save(key.apiKey, root)
  const expires = key.expiresAt === null ? '' : ` It expires ${key.expiresAt.slice(0, 10)}.`
  process.stdout.write(`Signed in. Created API key "${key.name}" and ${replaced ? 'replaced the' : 'saved it as your'} stored key (${dshHomeDisplay(resolveDshHome())}/${CREDENTIALS_FILENAME}, mode 600).${expires}\n`)
  const account = await accountOf(root, key.apiKey)
  if (account !== null) process.stdout.write(`Signed in as ${accountLabel(account)}.\n`)
  if (process.env[REF] !== undefined) process.stdout.write(`Note: ${REF} is also set in your environment; the stored key takes precedence.\n`)
  return 0
}

/** Revoke the stored key at the origin that issued it; never sends it anywhere else. */
async function revokeStored(stored: { key: string; origin: string | undefined } | undefined, root: string): Promise<ZeroboundsRevocation> {
  if (stored === undefined) return 'none'
  try { assertKeyOrigin(stored.origin, root) } catch (_otherOrigin) { return 'failed' }
  return revokeKey(root, stored.key)
}

async function logout(args: readonly string[]): Promise<number> {
  const root = baseURL(args)
  const revocation = await revokeStored(await storedKey(), root)
  const removed = await writeStoredRef(credentialsFile(), REF, undefined)
  await writeStoredRef(credentialsFile(), ORIGIN_REF, undefined)
  const keysPage = `${new URL(root).origin}/keys`
  const note = signOutMessage(revocation)
  process.stdout.write(!removed
    ? 'No stored Zerobounds API key.\n'
    : note === null
      ? 'Signed out. The key was revoked and removed from this computer.\n'
      : `${note} ${keysPage}\n`)
  if ((process.env[REF]?.trim() ?? '') !== '') process.stdout.write(`${REF} is still set in your environment.\n`)
  return 0
}

async function usage(args: readonly string[]): Promise<number> {
  const stored = await storedKey()
  const root = baseURL(args)
  // A stored key goes only to the origin that issued it.
  if (stored !== undefined) assertKeyOrigin(stored.origin, root)
  const key = stored?.key ?? process.env[REF]?.trim()
  const state = new UsageState(new URL(root).host, [80, 95])
  let account: ZeroboundsAccount | null = null
  if (key === undefined || key.length === 0) {
    state.setConnection(false, new URL(root).host)
  } else {
    try {
      const [report, me] = await Promise.all([
        zbJson<Parameters<UsageState['applyReport']>[0]>({ baseURL: root, apiKey: () => Promise.resolve(key) }, '/usage'),
        accountOf(root, key),
      ])
      state.applyReport(report)
      account = me
    } catch (error) {
      process.stderr.write(`zb: ${llmErrorOf(error).message}\n`)
      return 1
    }
  }
  const snapshot: ZeroboundsUsageSnapshot = state.snapshot()
  if (args.includes('--json')) process.stdout.write(`${JSON.stringify({ ...snapshot, account }, null, 2)}\n`)
  else process.stdout.write(`${account === null ? '' : `Signed in as ${accountLabel(account)}\n\n`}${usageReport(snapshot)}\n\n${statusLine(snapshot)}\n`)
  return snapshot.configured ? 0 : 1
}

/**
 * Run one account subcommand.
 * @param command - `login`, `logout` or `usage`.
 * @param args - arguments after the subcommand.
 * @returns the process exit code.
 */
export async function runAccount(command: typeof ACCOUNT_COMMANDS[number], args: readonly string[]): Promise<number> {
  if (args.includes('-h') || args.includes('--help')) { process.stdout.write(`${HELP}\n`); return 0 }
  try {
    switch (command) {
      case 'login': return await login(args)
      case 'logout': return await logout(args)
      case 'usage': return await usage(args)
      default: command satisfies never; return 1
    }
  } catch (error) {
    process.stderr.write(`zb: ${error instanceof Error ? error.message : String(error)}\n`)
    return 1
  }
}
