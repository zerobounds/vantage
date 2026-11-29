/**
 * Zerobounds in the Web UI (and the Desktop app, which runs the same UI):
 *
 * - the account launcher in the sidebar foot (`settings.launcher`): avatar,
 *   name and a menu with Account, Settings, the API keys page and Sign out;
 * - Settings > Account (`settings.section`): profile, 5-hour and weekly usage
 *   with exact numbers, this key's cap, banked resets, the key's name and
 *   expiry, and Sign out. Pasted keys have no profile (`GET /me` answers 403)
 *   and still show usage;
 * - sign-in without a terminal: on the signed-out home
 *   (`conversation.hero.frame`) and on the Account page, "Sign in with
 *   Zerobounds" runs the browser flow on the Host (loopback callback), "Use a
 *   code instead" shows a device code, and "Add an API key" saves a pasted key;
 * - the usage pill in the composer dock, with a toast when a threshold is crossed;
 * - this chat's meter beside it (tokens and requests, sub-agents included; "Paused at limit"
 *   while the limit question is open);
 * - for staff accounts: a GPU / Tinker tag on each reply (a warning tag when our GPUs failed
 *   and Tinker answered), and a Backend choice (Auto / GPU / Tinker) in the model menu.
 *
 * The Host keeps the key, the numbers and the account (`ctx.zerobounds`); this
 * plugin reads them through the `zerobounds` Remote namespace. The key never
 * reaches the browser.
 */
import type { Context } from '@deepseek-ai/cordis'
// Type-only: declares ctx.remote and the generated `zerobounds` namespace.
import type {} from '@deepseek-ai/dsh-api-remotes/client'
// Type-only service merge for ctx.slots.
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
// Type-only: declares the `conversation.composer.dock` and `conversation.hero.frame` slots.
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
// Type-only: declares the `settings.launcher`, `settings.section` and `settings.section.icon` slots.
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
// Type-only: declares `conversation.chat.assistant-actions`.
import type {} from '@deepseek-ai/dsh-client-ui-chat/client'
// Type-only: declares `conversation.input.model.options` and `conversation.input.model.pane`.
import type {} from '@deepseek-ai/dsh-client-ui-model-selection/client'
// Type-only: declares the `shell.top` slot above the main area.
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import { createElement } from 'react'
import type { ZeroboundsBackend } from '@deepseek-ai/dsh-zerobounds/types'
import { IconUserOutlineMedium } from '@deepseek-ai/dsh-client-ui-primitives'
import { AccountLauncher, ACCOUNT_SECTION } from './AccountLauncher.tsx'
import { AccountSection } from './AccountSection.tsx'
import { BACKEND_PANE, BackendPane, BackendRow } from './BackendPicker.tsx'
import { ChatMeterPill } from './ChatMeterPill.tsx'
import { ReplyBackend } from './ReplyBackend.tsx'
import { AnnouncementBanner } from './AnnouncementBanner.tsx'
import { AnnouncementsController, type DismissalStorage } from './announcements.ts'
import { hooksOf, ZeroboundsController, type ControllerEnvironment, type OpenedWindow, type ZeroboundsRemote } from './controller.ts'
import { SignInFrame } from './SignInFrame.tsx'
import { UsagePill } from './UsagePill.tsx'

export { ZeroboundsController } from './controller.ts'
export type { ControllerEnvironment, OpenedWindow, RemoteResult, ZeroboundsRemote } from './controller.ts'

/** Required services: slots and the generated Remote namespace. */
export const inject = ['slots', 'remote', 'remote.zerobounds', 'remote.zbAnnouncements']

const POLL_MS = 15_000
const ANNOUNCEMENTS_POLL_MS = 5 * 60_000

/** Local storage, or null where the browser refuses it (private mode, sandboxed frames). */
function localStore(): DismissalStorage | null {
  try {
    return globalThis.localStorage
  } catch (_blocked) {
    return null
  }
}
const ACCOUNT_POLL_MS = 60_000

/**
 * Open a new window without giving the page it shows a handle back to this one.
 * @param url - the page, or `''` for a blank tab to send on later.
 * @returns the window, or null when the browser blocked it (Desktop always answers null and uses the system browser).
 */
function openDetached(url: string): Window | null {
  const tab = window.open(url, '_blank')
  if (tab === null) return null
  try { tab.opener = null } catch (_crossOrigin) { /* already detached */ }
  return tab
}

/** The page's own window opening and timers. */
function browserEnvironment(remoteHost: boolean): ControllerEnvironment {
  return {
    desktop: 'dshDesktop' in globalThis,
    remoteHost,
    open: (url) => {
      const tab = openDetached(url)
      if (tab !== null && url === '') {
        try {
          tab.document.title = 'Zerobounds'
          tab.document.body.style.cssText = 'font: 15px system-ui, sans-serif; color: #575757; padding: 48px; text-align: center'
          tab.document.body.textContent = 'Opening Zerobounds…'
        } catch (_unavailable) { /* the tab still navigates */ }
      }
      return tab as OpenedWindow | null
    },
    setTimeout: (handler, ms) => globalThis.setTimeout(handler, ms),
    clearTimeout: (handle) => { globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>) },
  }
}

/**
 * Poll the Host usage snapshot and account, and register the launcher, the
 * Account page, the signed-out home and the composer pill.
 * @param ctx - Client root context.
 */
export function apply(ctx: Context): void {
  const remote = ctx.remote.zerobounds as unknown as ZeroboundsRemote
  const zb = new ZeroboundsController(remote, browserEnvironment(!ctx.remote.$host.isLoopback))
  const hooks = hooksOf(zb)
  const openLink = (url: string): void => { openDetached(url) }
  const signOut = (): Promise<void> => zb.signOut()
  ctx.effect(() => {
    zb.poll()
    zb.readAccount()
    const timer = setInterval(() => { zb.poll() }, POLL_MS)
    const accountTimer = setInterval(() => { zb.readAccount() }, ACCOUNT_POLL_MS)
    const onFocus = () => { zb.poll(); zb.readAccount() }
    window.addEventListener('focus', onFocus)
    return () => {
      zb.dispose()
      clearInterval(timer)
      clearInterval(accountTimer)
      window.removeEventListener('focus', onFocus)
    }
  }, 'zerobounds: usage and account polling')
  const announcements = new AnnouncementsController(ctx.remote.zbAnnouncements, localStore())
  ctx.effect(() => {
    void announcements.refresh()
    const timer = setInterval(() => { void announcements.refresh() }, ANNOUNCEMENTS_POLL_MS)
    const onFocus = () => { void announcements.refresh(true) }
    window.addEventListener('focus', onFocus)
    return () => {
      clearInterval(timer)
      window.removeEventListener('focus', onFocus)
    }
  }, 'zerobounds: site announcements')
  ctx.slots.inject('shell.top', () => ctx.slots.register({
    name: 'shell.top', id: 'zerobounds-announcements',
    inject: () => ({ hooks: { zbAnnouncements: announcements.visible }, announcements, openLink }),
  }, AnnouncementBanner))
  ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
    name: 'conversation.composer.dock', id: 'zerobounds-usage', order: 2,
    inject: () => ({ hooks: { zbUsage: zb.usage }, refresh: () => { zb.poll(true) } }),
  }, UsagePill))
  ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
    name: 'conversation.composer.dock', id: 'zerobounds-chat', order: 3,
    inject: sessionId => ({ hooks: { zbChat: zb.chat(sessionId) }, read: () => { zb.readChat(sessionId) } }),
  }, ChatMeterPill))
  ctx.slots.inject('conversation.chat.assistant-actions', () => ctx.slots.register({
    name: 'conversation.chat.assistant-actions', id: 'zerobounds-backend', order: 20,
  }, ReplyBackend))
  const picker = (sessionId: string) => ({
    hooks: { zbAccount: zb.account, zbChat: zb.chat(sessionId), zbModelBackends: zb.modelBackends },
    provider: 'zerobounds',
    read: () => { zb.readChat(sessionId); zb.readModelBackends() },
    choose: (backend: ZeroboundsBackend) => zb.setBackend(sessionId, backend),
  })
  ctx.slots.inject('conversation.input.model.options', () => ctx.slots.register({
    name: 'conversation.input.model.options', id: 'zerobounds-backend', inject: picker,
  }, BackendRow))
  ctx.slots.inject('conversation.input.model.pane', () => ctx.slots.register({
    name: 'conversation.input.model.pane', key: BACKEND_PANE, inject: picker,
  }, BackendPane))
  ctx.slots.inject('settings.launcher', () => ctx.slots.register({
    name: 'settings.launcher',
    inject: () => ({ hooks: { zbAccount: zb.account, zbUsage: zb.usage }, signOut, openLink, signInAfterSignOut: !('dshDesktop' in globalThis) }),
  }, AccountLauncher))
  ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section', id: ACCOUNT_SECTION, order: -20, label: 'Account',
    inject: () => ({ hooks, zb, openLink }),
  }, AccountSection))
  ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
    name: 'settings.section.icon', id: ACCOUNT_SECTION,
  }, ({ size }: { size: number }) => createElement(IconUserOutlineMedium, { size })))
  ctx.slots.inject('conversation.hero.frame', () => ctx.slots.register({
    name: 'conversation.hero.frame', id: 'zerobounds-sign-in', order: 100,
    inject: () => ({ hooks: { zbUsage: zb.usage, zbSignIn: zb.signIn, zbPageBlocked: zb.pageBlocked }, zb }),
  }, SignInFrame))
}
