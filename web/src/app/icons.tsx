/** Icons for the window chrome. Inline SVG with `currentColor`; decorative (the button carries the name). */

import { color } from "@inline/ui/tokens/color.stylex"
import * as stylex from "@stylexjs/stylex"

const styles = stylex.create({
  quiet: { flexShrink: 0, color: color.secondaryLabel },
  directional: { transform: { default: null, ":dir(rtl)": "scaleX(-1)" } },
})

export function SidebarIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <rect x="1.75" y="2.75" width="12.5" height="10.5" rx="2" stroke="currentColor" stroke-width="1.3" />
      <path d="M6 3v10" stroke="currentColor" stroke-width="1.3" />
    </svg>
  )
}

export function UpdateIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M8 2.5v8M4.5 7 8 10.5 11.5 7M3 13.5h10" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" />
    </svg>
  )
}

/** Home, in the space picker (Mac `house`). */
export function HomeIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 18 18" fill="none" aria-hidden="true" {...stylex.attrs(styles.quiet)}>
      <path d="M2 8.6 9 2.5l7 6.1M3.9 7.2v7.3c0 .6.4 1 1 1h8.2c.6 0 1-.4 1-1V7.2" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" />
      <path d="M7.2 15.3v-4.1c0-.4.3-.7.7-.7h2.2c.4 0 .7.3.7.7v4.1" stroke="currentColor" stroke-width="1.35" stroke-linejoin="round" />
    </svg>
  )
}

/** The sidebar's New button (a plus). */
export function PlusIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M8 3v10M3 8h10" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" />
    </svg>
  )
}

/** The footer's Settings button (a gear). */
export function GearIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <circle cx="8" cy="8" r="1.9" stroke="currentColor" stroke-width="1.3" />
      <circle cx="8" cy="8" r="4.7" stroke="currentColor" stroke-width="1.3" />
      {/* Eight teeth. */}
      <circle cx="8" cy="8" r="6.1" stroke="currentColor" stroke-width="1.7" stroke-dasharray="2.2 2.59" stroke-dashoffset="1.1" />
    </svg>
  )
}

/** The footer's Search button (a magnifying glass). */
export function SearchIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <circle cx="7" cy="7" r="4.5" stroke="currentColor" stroke-width="1.4" />
      <path d="m10.4 10.4 3.1 3.1" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" />
    </svg>
  )
}

/** The footer's Notifications button (a bell; with a stroke through it while they are off). */
export function BellIcon(props: { off?: boolean }) {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d={`M8 2.2c-2.2 0-3.7 1.6-3.7 3.8 0 2.9-1.3 3.7-1.3 4.9h10c0-1.2-1.3-2-1.3-4.9 0-2.2-1.5-3.8-3.7-3.8ZM6.7 13.2c.3.4.8.6 1.3.6s1-.2 1.3-.6${props.off ? "M2.5 2.5l11 11" : ""}`}
        stroke="currentColor"
        stroke-width="1.3"
        stroke-linecap="round"
        stroke-linejoin="round"
      />
    </svg>
  )
}

/** Back to the list at phone width; points the other way in a right-to-left interface. */
export function BackIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true" {...stylex.attrs(styles.directional)}>
      <path d="M10 3 5 8l5 5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" />
    </svg>
  )
}

/** A menu's chevron beside its title. */
export function ChevronIcon() {
  return (
    <svg width="8" height="8" viewBox="0 0 8 8" fill="none" aria-hidden="true">
      <path d="M1.5 2.8 4 5.3l2.5-2.5" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" />
    </svg>
  )
}

/** Inline's mark, for an empty window. */
export function InlineMark() {
  return (
    <svg width="44" height="44" viewBox="0 0 54 54" fill="none" aria-hidden="true">
      <rect x="5" y="5" width="44" height="44" rx="16" stroke="currentColor" stroke-width="10" />
      <rect x="17" y="17" width="10" height="20" rx="4" fill="currentColor" />
    </svg>
  )
}
