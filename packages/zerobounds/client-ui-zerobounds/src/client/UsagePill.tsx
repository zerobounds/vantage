/** The composer status pill for Zerobounds usage. */
import { memo, useEffect, useRef, useState } from 'react'
import { IconWarningOutlineRegular, Toast } from '@deepseek-ai/dsh-client-ui-primitives'
import type { SnapshotSelectorHook } from '@deepseek-ai/dsh-client-ui-slots'
import type { ZeroboundsUsageLevel, ZeroboundsUsageSnapshot } from '@deepseek-ai/dsh-zerobounds/types'
import { leftPercent } from './format.ts'
import css from './UsagePill.module.css'

/** Props injected by the dock registration. */
export interface UsagePillProps {
  useZbUsage: SnapshotSelectorHook<ZeroboundsUsageSnapshot | null>
  refresh: () => void
}

const RANK: Record<ZeroboundsUsageLevel, number> = { ok: 0, warn: 1, critical: 2, exhausted: 3 }

/**
 * The pill's words, in the chat site's terms: what is left, not what is used.
 * @param snapshot - the Host's usage.
 * @returns e.g. "5h 62% left · week 88% left".
 */
export function pillLabel(snapshot: ZeroboundsUsageSnapshot): string {
  if (!snapshot.configured) return 'Not signed in'
  if (snapshot.unlimited) return 'No usage limits'
  const parts: string[] = []
  const session = snapshot.session === null ? null : leftPercent(snapshot.session)
  const weekly = snapshot.weekly === null ? null : leftPercent(snapshot.weekly)
  const key = snapshot.apiKey === null ? null : leftPercent(snapshot.apiKey)
  if (session !== null) parts.push(`5h ${session}% left`)
  if (weekly !== null) parts.push(`week ${weekly}% left`)
  if (key !== null && key < Math.min(session ?? 100, weekly ?? 100)) parts.push(`key ${key}% left`)
  if (parts.length === 0) return snapshot.error === null ? 'Usage' : 'Usage unavailable'
  return parts.join(' · ')
}

/**
 * Render `5h 59% left · week 63% left`; the full `/usage` report is its tooltip, and a click re-reads `GET /usage`.
 * @param props - the usage selector hook and refresh action.
 * @returns the pill, or nothing before the first snapshot.
 */
export const UsagePill = memo(function UsagePill({ useZbUsage, refresh }: UsagePillProps) {
  const snapshot = useZbUsage(value => value)
  const [toast, setToast] = useState<string | null>(null)
  const shown = useRef<ZeroboundsUsageLevel>('ok')
  const level = snapshot?.level ?? 'ok'
  const warning = snapshot?.warning ?? null
  useEffect(() => {
    if (RANK[level] > RANK[shown.current] && warning !== null) setToast(warning)
    shown.current = level
  }, [level, warning])
  if (snapshot === null) return null
  return (
    <>
      <button
        type="button"
        className={css.pill}
        data-composer-stat="zerobounds-usage"
        data-level={snapshot.level}
        title={snapshot.report}
        aria-label={`Zerobounds usage: ${snapshot.warning ?? pillLabel(snapshot)}. Refresh`}
        onClick={refresh}
      >
        {snapshot.level !== 'ok' && <IconWarningOutlineRegular size={14} />}
        <span className={css.label}>{pillLabel(snapshot)}</span>
      </button>
      {toast !== null && <Toast text={toast} icon={<IconWarningOutlineRegular size={18} />} onDone={() => { setToast(null) }} />}
    </>
  )
})
