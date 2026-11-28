/**
 * Zerobounds usage in the composer dock: a compact pill with the 5-hour and
 * weekly percentages and time to reset, colored at 80% and 95%, a toast when
 * a threshold is crossed, and the full `/usage` report as its tooltip. The
 * Host keeps the numbers (`ctx.zerobounds`); this plugin polls the cached
 * snapshot, which costs no model call.
 */
import type { Context } from '@deepseek-ai/cordis'
// Type-only: declares ctx.remote and the generated `zerobounds` namespace.
import type {} from '@deepseek-ai/dsh-api-remotes/client'
// Type-only service merge for ctx.slots.
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
// Type-only: declares the `conversation.composer.dock` slot.
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { ZeroboundsUsageSnapshot } from '@deepseek-ai/dsh-zerobounds/types'
import { UsagePill } from './UsagePill.tsx'

/** Required services: slots and the generated Remote namespace. */
export const inject = ['slots', 'remote', 'remote.zerobounds']

const POLL_MS = 15_000

/**
 * Poll the Host usage snapshot and register the composer pill.
 * @param ctx - Client root context.
 */
export function apply(ctx: Context): void {
  const usage = createSnapshotStore<ZeroboundsUsageSnapshot | null>(null)
  let stopped = false
  let inflight = false
  const poll = (fresh = false) => {
    if (stopped || inflight) return
    inflight = true
    const call = fresh ? ctx.remote.zerobounds.refresh() : ctx.remote.zerobounds.snapshot()
    call.then((result) => {
      if (stopped) return
      if (result.ok) usage.set(result.value)
      else console.warn('[zerobounds] usage unavailable:', result.error)
    }).catch((error: unknown) => { console.warn('[zerobounds] usage unavailable:', error) })
      .finally(() => { inflight = false })
  }
  ctx.effect(() => {
    poll()
    const timer = setInterval(() => { poll() }, POLL_MS)
    const onFocus = () => { poll() }
    window.addEventListener('focus', onFocus)
    return () => {
      stopped = true
      clearInterval(timer)
      window.removeEventListener('focus', onFocus)
    }
  }, 'zerobounds: usage polling')
  ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
    name: 'conversation.composer.dock', id: 'zerobounds-usage', order: 2,
    inject: () => ({ hooks: { zbUsage: usage }, refresh: () => { poll(true) } }),
  }, UsagePill))
}
