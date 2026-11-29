/**
 * Browser-side state for the Zerobounds account: usage, the signed-in profile
 * and the in-app sign-in. Every value comes from the Host (`zerobounds`
 * Remote namespace); the API key itself never reaches the browser.
 */
import { createSnapshotStore, type ObservableSnapshot, type SnapshotStore } from '@deepseek-ai/dsh-client-store'
import { isSitePage } from './site.ts'
import type {
  ZeroboundsAccount, ZeroboundsBackend, ZeroboundsModelBackends, ZeroboundsSaveKeyResult, ZeroboundsSessionView,
  ZeroboundsSignInView, ZeroboundsSignOutResult, ZeroboundsUsageSnapshot, ZeroboundsUseResetResult,
} from '@deepseek-ai/dsh-zerobounds/types'

/** A Remote call's envelope. */
export type RemoteResult<T> = { ok: true; value: T } | { ok: false; error: unknown }

/** The `zerobounds` Remote namespace, as far as this plugin uses it. */
export interface ZeroboundsRemote {
  snapshot(): Promise<RemoteResult<ZeroboundsUsageSnapshot>>
  refresh(): Promise<RemoteResult<ZeroboundsUsageSnapshot>>
  account(): Promise<RemoteResult<ZeroboundsAccount | null>>
  signOut(): Promise<RemoteResult<ZeroboundsSignOutResult>>
  signIn(method: 'browser' | 'device'): Promise<RemoteResult<ZeroboundsSignInView>>
  signInState(): Promise<RemoteResult<ZeroboundsSignInView | null>>
  cancelSignIn(): Promise<RemoteResult<ZeroboundsSignInView | null>>
  saveKey(value: string): Promise<RemoteResult<ZeroboundsSaveKeyResult>>
  useReset(): Promise<RemoteResult<ZeroboundsUseResetResult>>
  session(sessionId: string): Promise<RemoteResult<ZeroboundsSessionView>>
  setBackend(sessionId: string, backend: ZeroboundsBackend): Promise<RemoteResult<ZeroboundsSessionView>>
  modelBackends(): Promise<RemoteResult<ZeroboundsModelBackends>>
}

/** A window this page opened and may still point somewhere (a browser tab). */
export interface OpenedWindow {
  closed: boolean
  location: { replace(url: string): void }
  close(): void
}

/** Page facilities, replaceable in tests. */
export interface ControllerEnvironment {
  /** Opens a URL (or a blank tab, for `''`) in a new window; null when blocked. */
  open(url: string): OpenedWindow | null
  /** Desktop opens links in the system browser and has no tabs to prepare. */
  readonly desktop: boolean
  /**
   * The page talks to a Host on another machine (remote access): the website's redirect to
   * 127.0.0.1 would reach this browser's machine, not the Host, so sign-in uses a code.
   */
  readonly remoteHost?: boolean
  setTimeout(handler: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

const FINISHED = new Set(['done', 'failed', 'expired', 'cancelled'])
const SIGN_IN_POLL_MS = 1000

/** Account state and actions shared by the launcher, the account page and the sign-in panel. */
export class ZeroboundsController {
  readonly usage = createSnapshotStore<ZeroboundsUsageSnapshot | null>(null)
  readonly account = createSnapshotStore<ZeroboundsAccount | null>(null)
  /** Whether `GET /me` has answered for the current key (so "no profile" is known, not pending). */
  readonly accountKnown = createSnapshotStore<boolean>(false)
  readonly signIn = createSnapshotStore<ZeroboundsSignInView | null>(null)
  /** Whether the approval page could not be opened automatically (pop-up blocked). */
  readonly pageBlocked = createSnapshotStore<boolean>(false)
  /** What the last sign-out said about the key (not revoked, or a pasted key); null when there is nothing to add. */
  readonly signOutNote = createSnapshotStore<string | null>(null)
  private stopped = false
  private inflight = false
  private accountInflight = false
  private configured: boolean | undefined
  private signInTimer: unknown
  private readonly chats = new Map<string, { store: SnapshotStore<ZeroboundsSessionView | null>; inflight: boolean }>()
  /** Where each model can run; read once a staff account is known. */
  readonly modelBackends = createSnapshotStore<ZeroboundsModelBackends | null>(null)
  private backendsRead = false

  /**
   * @param remote - the Host's `zerobounds` namespace.
   * @param env - window opening and timers.
   */
  constructor(private readonly remote: ZeroboundsRemote, private readonly env: ControllerEnvironment) {}

  /** Stop polling and drop late answers. */
  dispose(): void {
    this.stopped = true
    if (this.signInTimer !== undefined) this.env.clearTimeout(this.signInTimer)
  }

  /** Read the signed-in profile (`GET /me` through the Host). */
  readAccount(): void {
    if (this.stopped || this.accountInflight) return
    this.accountInflight = true
    this.remote.account().then((result) => {
      if (this.stopped) return
      // An older Host without `account` answers an error: show no profile.
      this.account.set(result.ok ? result.value : null)
      this.accountKnown.set(true)
    }).catch((error: unknown) => { console.warn('[zerobounds] account unavailable:', error) })
      .finally(() => { this.accountInflight = false })
  }

  /**
   * Read usage; `fresh` asks the Host to call `GET /usage` now.
   * @param fresh - bypass the Host's cache.
   */
  poll(fresh = false): void {
    if (this.stopped || this.inflight) return
    this.inflight = true
    const call = fresh ? this.remote.refresh() : this.remote.snapshot()
    call.then((result) => {
      if (this.stopped) return
      if (!result.ok) { console.warn('[zerobounds] usage unavailable:', result.error); return }
      this.applyUsage(result.value)
    }).catch((error: unknown) => { console.warn('[zerobounds] usage unavailable:', error) })
      .finally(() => { this.inflight = false })
  }

  private applyUsage(snapshot: ZeroboundsUsageSnapshot): void {
    this.usage.set(snapshot)
    // A key appearing or disappearing (sign-in, sign-out, zb login elsewhere) changes who is signed in.
    if (this.configured !== undefined && this.configured !== snapshot.configured) {
      this.account.set(null)
      this.accountKnown.set(!snapshot.configured)
      if (snapshot.configured) this.readAccount()
    }
    this.configured = snapshot.configured
  }

  /**
   * One chat's meter and backend (a sub-agent Session shows its top-level chat's).
   * @param sessionId - the Session shown.
   * @returns its store; null until the Host answers.
   */
  chat(sessionId: string): SnapshotStore<ZeroboundsSessionView | null> {
    let entry = this.chats.get(sessionId)
    if (entry === undefined) {
      entry = { store: createSnapshotStore<ZeroboundsSessionView | null>(null), inflight: false }
      this.chats.set(sessionId, entry)
    }
    return entry.store
  }

  /**
   * Re-read one chat's meter.
   * @param sessionId - the Session shown.
   */
  readChat(sessionId: string): void {
    const store = this.chat(sessionId)
    const entry = this.chats.get(sessionId)
    if (this.stopped || entry === undefined || entry.inflight) return
    entry.inflight = true
    this.remote.session(sessionId).then((result) => {
      // An older Host without `session` answers an error: show no meter.
      if (!this.stopped && result.ok) store.set(result.value)
    }).catch((error: unknown) => { console.warn('[zerobounds] chat meter unavailable:', error) })
      .finally(() => { entry.inflight = false })
  }

  /**
   * Choose the backend a chat asks for (staff).
   * @param sessionId - the Session shown.
   * @param backend - auto, gpu or tinker.
   * @returns null when saved, else why not.
   */
  async setBackend(sessionId: string, backend: ZeroboundsBackend): Promise<string | null> {
    try {
      const result = await this.remote.setBackend(sessionId, backend)
      if (!result.ok) return "Couldn't change the backend. Try again."
      if (!this.stopped) this.chat(sessionId).set(result.value)
      return null
    } catch (_disconnected) {
      return "Couldn't reach Harness. Check that it's still running, then try again."
    }
  }

  /** Read where each model can run, once per page (staff only see it). */
  readModelBackends(): void {
    if (this.stopped || this.backendsRead) return
    this.backendsRead = true
    this.remote.modelBackends().then((result) => {
      if (!this.stopped && result.ok) this.modelBackends.set(result.value)
    }).catch(() => { this.backendsRead = false })
  }

  /** Revoke the stored key (keys from sign-in) and remove it from this computer. */
  async signOut(): Promise<void> {
    try {
      const result = await this.remote.signOut()
      if (!result.ok) { console.warn('[zerobounds] sign-out failed:', result.error); return }
      if (this.stopped) return
      // An older Host answers without a message.
      this.signOutNote.set(result.value.message ?? null)
      this.account.set(null)
      this.accountKnown.set(true)
      this.signIn.set(null)
      this.applyUsage(result.value.usage)
    } catch (error) {
      console.warn('[zerobounds] sign-out failed:', error)
    }
  }

  /**
   * Start the browser sign-in. Call it from the click itself: outside Desktop a
   * blank tab is opened at once (a pop-up opened after an await is blocked) and
   * sent to the approval page once the Host has one.
   * @returns the attempt, or null when the Host refused.
   */
  async signInWithBrowser(): Promise<ZeroboundsSignInView | null> {
    if (this.env.remoteHost === true) return this.signInWithCode()
    const tab = this.env.desktop ? null : this.env.open('')
    this.pageBlocked.set(false)
    const view = await this.start('browser')
    if (view?.authorizeUrl == null) {
      tab?.close()
      return view
    }
    this.openApprovalPage(view.authorizeUrl, tab)
    return view
  }

  /**
   * Open the approval page again (the "Open the sign-in page" link's fallback for Desktop).
   * @param url - the attempt's approval page.
   * @param tab - a tab prepared during the click, if any.
   */
  openApprovalPage(url: string, tab: OpenedWindow | null = null): void {
    const site = this.usage.getSnapshot()?.siteUrl
    // Only a page of the site this Harness signs in to is opened.
    if (site !== undefined && !isSitePage(url, site)) { tab?.close(); return }
    if (tab !== null && !tab.closed) { tab.location.replace(url); return }
    const opened = this.env.open(url)
    // Desktop hands the URL to the system browser and reports no window either way.
    this.pageBlocked.set(opened === null && !this.env.desktop)
  }

  /** @returns the device-code attempt, or null when the Host refused. */
  signInWithCode(): Promise<ZeroboundsSignInView | null> {
    return this.start('device')
  }

  private async start(method: 'browser' | 'device'): Promise<ZeroboundsSignInView | null> {
    try {
      const result = await this.remote.signIn(method)
      if (!result.ok) {
        this.signIn.set(failed(method, "Couldn't start the sign-in. Try again."))
        return null
      }
      this.follow(result.value)
      return result.value
    } catch (_disconnected) {
      this.signIn.set(failed(method, "Couldn't reach Harness. Check that it's still running, then try again."))
      return null
    }
  }

  /** Cancel the running sign-in. */
  async cancelSignIn(): Promise<void> {
    if (this.signInTimer !== undefined) { this.env.clearTimeout(this.signInTimer); this.signInTimer = undefined }
    try {
      const result = await this.remote.cancelSignIn()
      if (!this.stopped) this.signIn.set(result.ok ? null : this.signIn.getSnapshot())
    } catch (_disconnected) {
      this.signIn.set(null)
    }
    this.pageBlocked.set(false)
  }

  /** Forget a finished attempt (back to the choices). */
  dismissSignIn(): void {
    const view = this.signIn.getSnapshot()
    if (view === null || FINISHED.has(view.phase)) this.signIn.set(null)
  }

  private follow(view: ZeroboundsSignInView): void {
    if (this.stopped) return
    this.signIn.set(view)
    if (this.signInTimer !== undefined) this.env.clearTimeout(this.signInTimer)
    this.signInTimer = undefined
    if (view.phase === 'done') {
      this.pageBlocked.set(false)
      this.poll(true)
      this.readAccount()
      return
    }
    if (FINISHED.has(view.phase)) return
    this.signInTimer = this.env.setTimeout(() => {
      this.signInTimer = undefined
      this.remote.signInState().then((result) => {
        if (!result.ok || result.value === null || result.value.id !== view.id) return
        this.follow(result.value)
      }).catch(() => { this.follow(view) })
    }, SIGN_IN_POLL_MS)
  }

  /**
   * Check and store a pasted key on the Host.
   * @param value - the key as pasted.
   * @returns null when saved, else why not.
   */
  async saveKey(value: string): Promise<string | null> {
    try {
      const result = await this.remote.saveKey(value)
      if (!result.ok) return "Couldn't save the key. Try again."
      if (!this.stopped) this.applyUsage(result.value.usage)
      return result.value.ok ? null : result.value.error ?? "Couldn't save the key. Try again."
    } catch (_disconnected) {
      return "Couldn't reach Harness. Check that it's still running, then try again."
    }
  }

  /** @returns null when a banked reset was spent, else why not. */
  async useReset(): Promise<string | null> {
    try {
      const result = await this.remote.useReset()
      if (!result.ok) return "Couldn't use the reset. Try again."
      if (!this.stopped) this.applyUsage(result.value.usage)
      return result.value.ok ? null : result.value.error ?? "Couldn't use the reset. Try again."
    } catch (_disconnected) {
      return "Couldn't reach Harness. Check that it's still running, then try again."
    }
  }
}

function failed(method: 'browser' | 'device', error: string): ZeroboundsSignInView {
  return { id: 'local', method, phase: 'failed', authorizeUrl: null, userCode: null, verificationUri: null, error }
}

/** Snapshot hooks the components receive (`use<Name>` selectors through the slot runtime). */
// A type alias, not an interface: hook maps must be assignable to the slots' index-signature record.
export type ZeroboundsHooks = {
  zbUsage: ObservableSnapshot<ZeroboundsUsageSnapshot | null>
  zbAccount: ObservableSnapshot<ZeroboundsAccount | null>
  zbAccountKnown: ObservableSnapshot<boolean>
  zbSignIn: ObservableSnapshot<ZeroboundsSignInView | null>
  zbPageBlocked: ObservableSnapshot<boolean>
  zbSignOutNote: ObservableSnapshot<string | null>
}

/**
 * The hook map for slot registrations.
 * @param controller - the account controller.
 * @returns observable stores keyed by hook name.
 */
export function hooksOf(controller: ZeroboundsController): ZeroboundsHooks {
  return {
    zbUsage: controller.usage, zbAccount: controller.account, zbAccountKnown: controller.accountKnown,
    zbSignIn: controller.signIn, zbPageBlocked: controller.pageBlocked, zbSignOutNote: controller.signOutNote,
  }
}
