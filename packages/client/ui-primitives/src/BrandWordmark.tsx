import type { IconProps } from './icons/props.ts'
import { FISH_LOGO_PATH, FISH_LOGO_VIEWBOX } from './FishLogo.tsx'

/** Display options for the brand wordmark. */
export interface BrandWordmarkProps extends IconProps {
  /** Whether the leading Z is the drawn mark (true, default) or a plain letter. */
  includeMark?: boolean | undefined
}

/**
 * Render the Zerobounds wordmark: the drawn Z followed by "erobounds", as on
 * chat.zerobounds.org. The text inherits the surrounding font in bold.
 * @param props.size - height in px (default 24; width follows the text).
 * @param props.className - extra class for layout placement.
 * @param props.includeMark - whether the leading Z is the drawn mark.
 * @returns the wordmark (decorative; the accessible name is "Zerobounds").
 */
export function BrandWordmark({ size = 24, className, includeMark = true }: BrandWordmarkProps) {
  const fontSize = size * 0.8
  return (
    <span
      className={className}
      role="img"
      aria-label="Zerobounds"
      style={{ display: 'inline-flex', alignItems: 'baseline', height: size, lineHeight: `${size}px`, fontSize, fontWeight: 700, letterSpacing: '-0.02em', whiteSpace: 'nowrap', color: 'currentColor' }}
    >
      {includeMark
        ? (
            <svg
              viewBox={`0 0 ${FISH_LOGO_VIEWBOX.width} ${FISH_LOGO_VIEWBOX.height}`}
              aria-hidden="true"
              style={{ height: '0.7em', width: 'auto', marginRight: '0.07em', fill: 'currentColor' }}
            >
              <path d={FISH_LOGO_PATH} />
            </svg>
          )
        : <span aria-hidden="true">Z</span>}
      <span aria-hidden="true">erobounds</span>
    </span>
  )
}
