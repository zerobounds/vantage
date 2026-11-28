/**
 * Zerobounds in the Web UI (and the Desktop app, which runs the same UI):
 *
 * - the usage pill in the composer dock: the 5-hour and weekly percentages and
 *   time to reset, colored at 80% and 95%, a toast when a threshold is crossed,
 *   and the full `/usage` report as its tooltip;
 * - the account spot in the sidebar foot (`sidebar.footer.action`, above
 *   Settings): name and email of the account behind a key from `zb login`
 *   (`GET /me`) and a "Sign out" button. Pasted and environment keys have no
 *   profile, so nothing is shown for them.
 *
 * The Host keeps the numbers and the account (`ctx.zerobounds`); this plugin
 * polls its cached values, which costs no model call.
 */
import type { Context } from '@deepseek-ai/cordis'
// Type-only: declares ctx.remote and the generated `zerobounds` namespace.
import type {} from '@deepseek-ai/dsh-api-remotes/client'
// Type-only service merge for ctx.slots.
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
// Type-only: declares the `conversation.composer.dock` slot.
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
// Type-only: declares the `sidebar.footer.action` slot.
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { ZeroboundsAccount, ZeroboundsUsageSnapshot } from '@deepseek-ai/dsh-zerobounds/types'
import { AccountSpot } from './AccountSpot.tsx'
import { UsagePill } from './UsagePill.tsx'

/** Required services: slots and the generated Remote namespace. */
export const inject = ['slots', 'remote', 'remote.zerobounds']

const POLL_MS = 15_000
const ACCOUNT_POLL_MS = 60_000

/**
 * Poll the Host usage snapshot and account, and register the composer pill and the account spot.
 * @param ctx - Client root context.
 */
export function apply(ctx: Context): void {
  const usage = createSnapshotStore<ZeroboundsUsageSnapshot | null>(null)
  const account = createSnapshotStore<ZeroboundsAccount | null>(null)
  let stopped = false
  let inflight = false
  let accountInflight = false
  let configured: boolean | undefined
  const readAccount = () => {
    if (stopped || accountInflight) return
    accountInflight = true
    ctx.remote.zerobounds.account().then((result) => {
      if (stopped) return
      // An older Host without `account` answers an error: show no account.
      account.set(result.ok ? result.value : null)
    }).catch((error: unknown) => { console.warn('[zerobounds] account unavailable:', error) })
      .finally(() => { accountInflight = false })
  }
  const poll = (fresh = false) => {
    if (stopped || inflight) return
    inflight = true
    const call = fresh ? ctx.remote.zerobounds.refresh() : ctx.remote.zerobounds.snapshot()
    call.then((result) => {
      if (stopped) return
      if (!result.ok) { console.warn('[zerobounds] usage unavailable:', result.error); return }
      usage.set(result.value)
      // A key appearing or disappearing (zb login / zb logout elsewhere) changes who is signed in.
      if (configured !== undefined && configured !== result.value.configured) readAccount()
      configured = result.value.configured
    }).catch((error: unknown) => { console.warn('[zerobounds] usage unavailable:', error) })
      .finally(() => { inflight = false })
  }
  const signOut = async (): Promise<void> => {
    try {
      const result = await ctx.remote.zerobounds.signOut()
      if (!result.ok) { console.warn('[zerobounds] sign-out failed:', result.error); return }
      if (stopped) return
      account.set(null)
      usage.set(result.value.usage)
      configured = result.value.usage.configured
    } catch (error) {
      console.warn('[zerobounds] sign-out failed:', error)
    }
  }
  ctx.effect(() => {
    poll()
    readAccount()
    const timer = setInterval(() => { poll() }, POLL_MS)
    const accountTimer = setInterval(() => { readAccount() }, ACCOUNT_POLL_MS)
    const onFocus = () => { poll(); readAccount() }
    window.addEventListener('focus', onFocus)
    return () => {
      stopped = true
      clearInterval(timer)
      clearInterval(accountTimer)
      window.removeEventListener('focus', onFocus)
    }
  }, 'zerobounds: usage and account polling')
  ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
    name: 'conversation.composer.dock', id: 'zerobounds-usage', order: 2,
    inject: () => ({ hooks: { zbUsage: usage }, refresh: () => { poll(true) } }),
  }, UsagePill))
  ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
    name: 'sidebar.footer.action', id: 'zerobounds-account', order: 0,
    inject: () => ({ hooks: { zbAccount: account }, signOut }),
  }, AccountSpot))
}
