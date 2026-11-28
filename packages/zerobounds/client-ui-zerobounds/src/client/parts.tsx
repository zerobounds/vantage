/** Small pieces shared by the launcher, the account page and the sign-in panel. */
import type { ZeroboundsAccount, ZeroboundsUsageSnapshot, ZeroboundsUsageWindow } from '@deepseek-ai/dsh-zerobounds/types'
import { formatTokens, initials, leftPercent, periodLabel, untilLabel } from './format.ts'
import css from './parts.module.css'

/**
 * The account's initials in a neutral circle, as on chat.zerobounds.org.
 * @param props.account - the signed-in account; null draws a blank circle.
 * @param props.size - edge in px.
 * @returns a decorative avatar.
 */
export function Avatar({ account, size }: { account: ZeroboundsAccount | null; size: number }) {
  return (
    <span className={css.avatar} aria-hidden="true" style={{ width: size, height: size, fontSize: Math.round(size * 0.4) }}>
      {account === null ? '' : initials(account)}
    </span>
  )
}

/** Meter fill by what is left: neutral, amber at 20% or less, red at 10% or less. */
function tone(left: number): 'ok' | 'low' | 'out' {
  if (left <= 10) return 'out'
  if (left <= 20) return 'low'
  return 'ok'
}

/**
 * One limit as a labeled bar: "5-hour · 62% left", the bar, and the exact numbers with the reset time.
 * @param props.label - the window's name.
 * @param props.window - the window.
 * @param props.detail - whether to show the token numbers and reset time.
 * @returns the meter, or null for a window without a limit.
 */
export function UsageMeter({ label, window, detail = true }: { label: string; window: ZeroboundsUsageWindow; detail?: boolean }) {
  const left = leftPercent(window)
  if (left === null) return null
  const until = untilLabel(window.resetsAt)
  const level = tone(left)
  return (
    <div className={css.meter} data-zerobounds-meter={label}>
      <div className={css.meterHead}>
        <span className={css.meterLabel}>{label}</span>
        <span className={css.meterValue}><span className={css.meterPercent} data-level={level}>{left}%</span> left</span>
      </div>
      <span className={css.track} role="meter" aria-label={`${label} limit left`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={left}>
        <span className={css.fill} data-level={level} style={{ width: `${Math.max(left > 0 ? 2 : 0, left)}%` }} />
      </span>
      {detail && (
        <p className={css.meterDetail}>
          <span className={css.strong}>{formatTokens(window.remaining ?? 0)}</span> of {formatTokens(window.limit ?? 0)} tokens left
          {' · '}{until === null ? 'Starts with your next message' : `Resets in ${until}`}
        </p>
      )}
    </div>
  )
}

/**
 * The account's 5-hour and weekly limits, plus this key's own cap when it has one.
 * @param props.usage - the Host's usage snapshot.
 * @param props.detail - whether each bar shows exact numbers.
 * @param props.className - layout class.
 * @returns the meters, or a line for unlimited accounts.
 */
export function UsageMeters({ usage, detail = true, className }: { usage: ZeroboundsUsageSnapshot; detail?: boolean; className?: string }) {
  if (usage.unlimited) {
    return <p className={[css.unlimited, className].filter(Boolean).join(' ')}>No usage limits</p>
  }
  return (
    <div className={[css.meters, className].filter(Boolean).join(' ')} data-detail={detail}>
      {usage.session !== null && <UsageMeter label="5-hour" window={usage.session} detail={detail} />}
      {usage.weekly !== null && <UsageMeter label="Weekly" window={usage.weekly} detail={detail} />}
      {detail && usage.apiKey !== null && <UsageMeter label={`This key, ${periodLabel(usage.apiKey.period)}`} window={usage.apiKey} />}
    </div>
  )
}
