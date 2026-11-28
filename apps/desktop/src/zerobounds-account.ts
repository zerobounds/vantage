/**
 * Zerobounds sign-in for the native welcome window. It runs the same browser
 * flow as `zb login` (system browser, PKCE, loopback callback, device-code
 * fallback) from `@zerobounds/zb/login`, then stores the issued key through the
 * Host's credential store as `ZEROBOUNDS_API_KEY` — the same
 * `$DSH_HOME/.credentials.yaml` reference the CLI writes. No renderer receives
 * the key; account snapshots carry only the attempt phase and the sign-in URL
 * or device code the person needs.
 */
import { randomUUID } from 'node:crypto'
import { browserLogin, deviceLogin, LoginCancelledError, type IssuedKey, type LoginIo } from '@zerobounds/zb/login'
import type { AccountClientMetadata, SignInAttemptId } from '@deepseek-ai/dsh-deepseek-account/types'
import type { ZeroboundsAccountView, ZeroboundsAttemptView } from './welcome-api.ts'

/** The credential reference every Zerobounds profile resolves its key from. */
export const ZEROBOUNDS_KEY_REF = 'ZEROBOUNDS_API_KEY'

/** Default Zerobounds API root; `ZEROBOUNDS_BASE_URL` overrides it. */
export const ZEROBOUNDS_DEFAULT_BASE_URL = 'https://chat.zerobounds.org/api/v1'

export type { ZeroboundsAccountView, ZeroboundsAttemptView } from './welcome-api.ts'

/** Unary Host RPC used for credential metadata and writes. */
export type HostInvoke = (request: { namespace: string; method: string; args: Record<string, unknown> }) => Promise<unknown>

/** Native account operations; the same shape the DeepSeek account backend had. */
export interface DesktopAccountBackend {
  /** @returns current account snapshot. */
  state(): Promise<ZeroboundsAccountView>
  /** @param client - window identity (unused; kept for the welcome contract). @returns the new or running attempt. */
  start(client: AccountClientMetadata): Promise<ZeroboundsAccountView>
  /** @param id - attempt to cancel. @returns state after cancellation. */
  cancel(id: SignInAttemptId): Promise<ZeroboundsAccountView>
  /** @param client - window identity (unused). @returns state after removing the stored key. */
  signOut(client: AccountClientMetadata): Promise<ZeroboundsAccountView>
  /**
   * Observe sign-in progress and key removal (for example "Sign out" in the Web UI).
   * @param listener - state recipient.
   * @param failed - transport failure recipient.
   * @param expired - kept for the welcome contract; Zerobounds keys do not expire in-session.
   * @returns disposer.
   */
  watch(listener: (state: ZeroboundsAccountView) => void, failed: () => void, expired: () => void): () => void
}

/** Replaceable effects, for tests. */
export interface ZeroboundsAccountDeps {
  /** API root, e.g. https://chat.zerobounds.org/api/v1. */
  readonly baseURL: () => string
  /** Opens a URL in the system browser. */
  readonly openExternal: (url: string) => Promise<void>
  readonly browserLogin?: typeof browserLogin
  readonly deviceLogin?: typeof deviceLogin
  /** `User-Agent` for sign-in requests. */
  readonly userAgent: string
  /** Key-presence poll interval while watching, in ms. */
  readonly pollMs?: number
}

const TERMINAL = new Set(['succeeded', 'cancelled', 'expired', 'failed'])

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Normalize an API root the way the CLI does: no trailing slash, http(s) only.
 * @param value - configured root.
 * @returns normalized root.
 */
export function normalizeZeroboundsBaseURL(value: string): string {
  const url = new URL(value.trim())
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('desktop account: the Zerobounds API root must be http(s)')
  return url.href.replace(/\/+$/u, '')
}

/**
 * Create the Zerobounds account backend over the Host credential RPC.
 * @param invoke - authenticated Host RPC.
 * @param deps - browser, base URL and sign-in flows.
 * @returns native account operations.
 */
export function zeroboundsAccountBackend(invoke: HostInvoke, deps: ZeroboundsAccountDeps): DesktopAccountBackend {
  const runBrowser = deps.browserLogin ?? browserLogin
  const runDevice = deps.deviceLogin ?? deviceLogin
  const listeners = new Set<(state: ZeroboundsAccountView) => void>()
  let attempt: ZeroboundsAttemptView | null = null
  let abort: AbortController | undefined
  let lastStored: boolean | undefined

  const links = () => {
    const site = (() => { try { return new URL(deps.baseURL()).origin } catch { return 'https://chat.zerobounds.org' } })()
    return { usageUrl: `${site}/usage`, topUpUrl: `${site}/keys` }
  }
  const stored = async (): Promise<boolean> => {
    const described = await invoke({ namespace: 'credentials', method: 'describe', args: { refs: [ZEROBOUNDS_KEY_REF] } })
    if (!record(described)) throw new Error('desktop account: invalid credential metadata')
    const entry = described[ZEROBOUNDS_KEY_REF]
    return record(entry) && entry.configured === true
  }
  const view = (hasKey: boolean): ZeroboundsAccountView => ({
    status: hasKey ? 'credential-stored' : 'signed-out', links: links(), attempt,
  })
  const current = async (): Promise<ZeroboundsAccountView> => {
    const hasKey = await stored()
    // A completed sign-in whose key was removed since (Sign out in the Web UI) no longer describes this
    // computer; the welcome window returns to its entry page.
    if (!hasKey && attempt?.phase === 'succeeded') attempt = null
    lastStored = hasKey
    return view(hasKey)
  }
  const publish = async (): Promise<ZeroboundsAccountView> => {
    const state = await current()
    for (const listener of listeners) listener(state)
    return state
  }
  const settle = (id: SignInAttemptId, next: Partial<ZeroboundsAttemptView> & Pick<ZeroboundsAttemptView, 'phase'>): void => {
    if (attempt?.id !== id) return
    const { authorizeUrl: _url, userCode: _code, verificationUri: _uri, ...rest } = attempt
    attempt = { ...(TERMINAL.has(next.phase) ? rest : attempt), ...next }
  }
  const save = async (key: IssuedKey): Promise<void> => {
    await invoke({ namespace: 'credentials', method: 'set', args: { ref: ZEROBOUNDS_KEY_REF, value: key.apiKey } })
  }

  const run = async (id: SignInAttemptId, controller: AbortController): Promise<void> => {
    let base: string
    try { base = normalizeZeroboundsBaseURL(deps.baseURL()) }
    catch { settle(id, { phase: 'failed', errorCode: 'protocol' }); await publish().catch(() => undefined); return }
    const io: LoginIo = {
      say: () => {},
      signal: controller.signal,
      userAgent: deps.userAgent,
      sleep: ms => new Promise<void>((resolve) => { setTimeout(resolve, ms) }),
      openBrowser: async (url) => {
        settle(id, { phase: 'waiting-browser', authorizeUrl: url })
        void publish().catch(() => undefined)
        try { await deps.openExternal(url); return true } catch { return false }
      },
      showDeviceCode: (userCode, verificationUri) => {
        settle(id, { phase: 'waiting-browser', userCode, verificationUri, authorizeUrl: verificationUri })
        void publish().catch(() => undefined)
      },
    }
    try {
      const key = (await runBrowser(base, io)) ?? await runDevice(base, io)
      if (controller.signal.aborted) return
      settle(id, { phase: 'committing' })
      await publish().catch(() => undefined)
      try { await save(key) } catch {
        settle(id, { phase: 'failed', errorCode: 'storage' })
        await publish().catch(() => undefined)
        return
      }
      settle(id, { phase: 'succeeded' })
    } catch (error) {
      if (error instanceof LoginCancelledError || controller.signal.aborted) {
        settle(id, { phase: 'cancelled' })
      } else {
        const message = error instanceof Error ? error.message : ''
        const timedOut = /timed out/iu.test(message)
        const network = /could not reach/iu.test(message)
        settle(id, { phase: timedOut ? 'expired' : 'failed', errorCode: timedOut ? 'expired' : network ? 'network' : 'protocol' })
        console.warn(`desktop account: Zerobounds sign-in did not finish (${timedOut ? 'expired' : network ? 'network' : 'refused'})`)
      }
    } finally {
      if (abort === controller) abort = undefined
    }
    await publish().catch(() => undefined)
  }

  return {
    state: current,
    async start() {
      if (attempt !== null && !TERMINAL.has(attempt.phase)) return current()
      const id = randomUUID() as SignInAttemptId
      attempt = { id, phase: 'initializing' }
      const controller = new AbortController()
      abort = controller
      void run(id, controller)
      return current()
    },
    async cancel(id) {
      if (attempt?.id === id && !TERMINAL.has(attempt.phase) && attempt.phase !== 'committing') {
        abort?.abort()
        settle(id, { phase: 'cancelled' })
      }
      return publish()
    },
    async signOut() {
      abort?.abort()
      attempt = null
      await invoke({ namespace: 'credentials', method: 'unset', args: { ref: ZEROBOUNDS_KEY_REF } })
      return publish()
    },
    watch(listener, failed) {
      listeners.add(listener)
      const stop = new AbortController()
      // A call, not a narrowed property: the disposer can run while a poll awaits the Host.
      const open = (): boolean => !stop.signal.aborted
      let timer: ReturnType<typeof setTimeout> | undefined
      const poll = async (): Promise<void> => {
        if (!open()) return
        try {
          const before = lastStored
          const state = await current()
          if (open() && (before === undefined || before !== lastStored)) listener(state)
        } catch { if (open()) failed() }
        if (open()) timer = setTimeout(() => { void poll() }, deps.pollMs ?? 2000)
      }
      void poll()
      return () => { stop.abort(); clearTimeout(timer); listeners.delete(listener) }
    },
  }
}
