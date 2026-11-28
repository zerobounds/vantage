/** Pulsing Zerobounds mark for the running Chat status. */
import { FISH_LOGO_PATH, FISH_LOGO_VIEWBOX } from '@deepseek-ai/dsh-client-ui-primitives'
import css from './ChatView.module.css'

/**
 * Render the decorative running icon; CSS owns the pulse and its reduced-motion fallback.
 * @returns the mark inside the fixed running-icon footprint.
 */
export function RunningWhaleTail() {
  return (
    <span className={css.runningIcon} aria-hidden="true">
      <span className={css.runningWhaleAnimated} />
      <svg className={css.runningWhaleStill} width="100%" height="100%" viewBox={`0 -126 ${FISH_LOGO_VIEWBOX.width} ${FISH_LOGO_VIEWBOX.width}`} fill="none">
        <path d={FISH_LOGO_PATH} fill="currentColor" />
      </svg>
    </span>
  )
}
