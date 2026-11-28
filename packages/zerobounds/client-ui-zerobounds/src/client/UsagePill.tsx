/** The composer status pill for Zerobounds usage. */
import { memo, useEffect, useRef, useState } from 'react'
import { IconWarningOutlineRegular, Toast } from '@deepseek-ai/dsh-client-ui-primitives'
import type { SnapshotSelectorHook } from '@deepseek-ai/dsh-client-ui-slots'
import type { ZeroboundsUsageLevel, ZeroboundsUsageSnapshot } from '@deepseek-ai/dsh-zerobounds/types'
import css from './UsagePill.module.css'

/** Props injected by the dock registration. */
export interface UsagePillProps {
  useZbUsage: SnapshotSelectorHook<ZeroboundsUsageSnapshot | null>
  refresh: () => void
}

const RANK: Record<ZeroboundsUsageLevel, number> = { ok: 0, warn: 1, critical: 2, exhausted: 3 }

/**
 * Render `zb · 5h 41% (4h 38m) · week 37% (3d 2h)`; click re-reads `GET /usage`.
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
        aria-label={snapshot.warning ?? snapshot.statusLine}
        onClick={refresh}
      >
        {snapshot.level !== 'ok' && <IconWarningOutlineRegular size={14} />}
        <span className={css.label}>{snapshot.statusLine}</span>
      </button>
      {toast !== null && <Toast text={toast} icon={<IconWarningOutlineRegular size={18} />} onDone={() => { setToast(null) }} />}
    </>
  )
})
