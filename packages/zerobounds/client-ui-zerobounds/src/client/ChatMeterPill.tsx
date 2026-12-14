/** The composer pill for this chat's model use: tokens and requests so far, sub-agents included. */
import { memo, useEffect, useRef } from 'react'
import type { SnapshotSelectorHook } from '@deepseek-ai/dsh-client-ui-slots'
import type { ZeroboundsSessionView } from '@deepseek-ai/dsh-zerobounds/types'
import { formatTokens } from './format.ts'
import css from './UsagePill.module.css'

/** Props injected by the dock registration. */
export interface ChatMeterPillProps {
  useZbChat: SnapshotSelectorHook<ZeroboundsSessionView | null>
  /** Re-read this chat's meter from the Host. */
  read: () => void
}

/** How often the meter is re-read while the chat is on screen. */
const POLL_MS = 5000

/**
 * The pill's tooltip: the full counts, the limit, and what is running.
 * @param view - the chat's view.
 * @returns plain lines.
 */
export function chatMeterDetail(view: ZeroboundsSessionView): string {
  const { meter } = view
  const lines = [`This chat: ${meter.line}`]
  if (meter.limitText !== null) lines.push(meter.limitText)
  if (meter.running > 0 || meter.queued > 0) lines.push(`${meter.running} running${meter.queued > 0 ? `, ${meter.queued} waiting` : ''}`)
  return lines.join('\n')
}

/**
 * Show cumulative chat usage, including sub-agents.
 * @param props - the chat selector hook and refresh action.
 * @returns the pill, or nothing before this chat's first request.
 */
export const ChatMeterPill = memo(function ChatMeterPill({ useZbChat, read }: ChatMeterPillProps) {
  const view = useZbChat(value => value)
  const reader = useRef(read)
  reader.current = read
  useEffect(() => {
    reader.current()
    const timer = setInterval(() => { reader.current() }, POLL_MS)
    return () => { clearInterval(timer) }
  }, [])
  if (view === null || view.meter.requests === 0) return null
  const { meter } = view
  const detail = chatMeterDetail(view)
  const label = `Chat ${formatTokens(meter.promptTokens + meter.completionTokens)} tokens`
  return (
    <button
      type="button"
      className={css.pill}
      data-composer-stat="zerobounds-chat"
      title={detail}
      aria-label={`${detail.replace(/\n/gu, '. ')}. Refresh`}
      onClick={read}
    >
      <span className={css.label}>{label}</span>
    </button>
  )
})
