/** Glyphs for the composer, inline SVG in `currentColor`. */

import * as stylex from "@stylexjs/stylex"

const spin = stylex.keyframes({
  from: { transform: "rotate(0deg)" },
  to: { transform: "rotate(360deg)" },
})

const show = stylex.keyframes({ from: { opacity: 0 }, to: { opacity: 1 } })
const hide = stylex.keyframes({ from: { opacity: 1 }, to: { opacity: 0 } })

/** The Mac app's `arrow.up` send glyph. Does not mirror: up is up in both directions. */
export function SendIcon(props: { size?: number }) {
  const size = () => props.size ?? 18
  return (
    <svg width={size()} height={size()} viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width={1.8} stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="M8 13.2V3.2M3.9 7.1L8 2.9l4.1 4.2" />
    </svg>
  )
}

/**
 * A send being accepted: the send arrow, then, when it takes longer than a
 * quarter second, a small arc that turns (still under reduced motion). Most
 * sends are over before the arc would show, so the button does not blink.
 */
export function PendingIcon(props: { size?: number }) {
  const size = () => props.size ?? 18
  return (
    <span {...stylex.attrs(styles.pending)}>
      <span {...stylex.attrs(styles.layer, styles.leaving)}>
        <SendIcon size={size()} />
      </span>
      <span {...stylex.attrs(styles.layer, styles.arriving)}>
        <svg width={size()} height={size()} viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width={2} stroke-linecap="round" aria-hidden="true" {...stylex.attrs(styles.spinner)}>
          <path d="M8 2.5a5.5 5.5 0 1 1-5.5 5.5" />
        </svg>
      </span>
    </span>
  )
}

const styles = stylex.create({
  pending: { display: "inline-grid" },
  layer: { display: "inline-flex", gridArea: "1 / 1" },
  leaving: { animationName: hide, animationDuration: "0.1s", animationDelay: "0.25s", animationFillMode: "both" },
  arriving: { animationName: show, animationDuration: "0.1s", animationDelay: "0.25s", animationFillMode: "both" },
  spinner: {
    animationName: { default: spin, "@media (prefers-reduced-motion: reduce)": "none" },
    animationDuration: "0.8s",
    animationIterationCount: "infinite",
    animationTimingFunction: "linear",
  },
})

/** "Attach files": a plus, as the Mac composer's menu button. */
export function AttachIcon(props: { size?: number }) {
  const size = () => props.size ?? 18
  return (
    <svg width={size()} height={size()} viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width={1.75} stroke-linecap="round" aria-hidden="true">
      <path d="M8 3v10M3 8h10" />
    </svg>
  )
}

/** The Mac's `bell.slash`: sends do not notify. */
export function SilentIcon(props: { size?: number }) {
  const size = () => props.size ?? 14
  return (
    <svg width={size()} height={size()} viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width={1.6} stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="M5 5.5a3 3 0 0 1 5.6-1.5M11 7v2.5l1.5 2H5M3.5 11.5l1.5-2V7.5M6.75 13.25a1.5 1.5 0 0 0 2.5 0M2.5 2.5l11 11" />
    </svg>
  )
}

/** The Mac's `mic.fill`: record a voice message. */
export function MicIcon(props: { size?: number }) {
  const size = () => props.size ?? 18
  return (
    <svg width={size()} height={size()} viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width={1.4} stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <rect x="5.6" y=".9" width="4.8" height="8.6" rx="2.4" fill="currentColor" stroke="none" />
      <path d="M3.7 7.2v.7a4.3 4.3 0 0 0 8.6 0v-.7M8 12.3v2.5M5.7 14.9h4.6" />
    </svg>
  )
}

