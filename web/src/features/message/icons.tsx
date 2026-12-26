/**
 * Glyphs for message rows, as inline SVG in `currentColor` on a 16 unit grid.
 * Modeled on the SF Symbols the Mac app uses (`clock`, `checkmark`,
 * `exclamationmark.triangle`, `arrow.turn.down.right`, `face.smiling`,
 * `ellipsis`). Purely decorative: the control or row carries the label.
 */

import * as stylex from "@stylexjs/stylex"
import type { JSX } from "@solidjs/web"
import type { StateGlyph } from "./state"

type SvgProps = { size?: number; style?: stylex.StyleXStyles; children: JSX.Element }

export const Svg = (props: SvgProps) => (
  <svg
    width={props.size ?? 16}
    height={props.size ?? 16}
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    stroke-width={1.5}
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
   
    {...stylex.attrs(styles.icon, props.style)}
  >
    {props.children}
  </svg>
)

// Render functions, not nodes: a Solid JSX node is one DOM node, so each use
// draws its own.
const statePaths: Record<StateGlyph, () => JSX.Element> = {
  clock: () => (
    <>
      <circle cx="8" cy="8" r="6" />
      <path d="M8 4.6V8l2.3 1.5" />
    </>
  ),
  check: () => <path d="M3.2 8.6l3.1 3 6.5-7.2" stroke-width={1.7} />,
  warning: () => (
    <>
      <path d="M8 2.2L14.3 13.3H1.7Z" />
      <path d="M8 6.4v3.3" />
      <circle cx="8" cy="11.6" r="0.4" fill="currentColor" />
    </>
  ),
  // A dotted ring: neither the clock of "sending", the check of "sent", nor
  // the triangle of "failed".
  unknown: () => (
    <>
      <circle cx="8" cy="8" r="6" stroke-dasharray="1.6 2.1" />
      <circle cx="8" cy="8" r="1" fill="currentColor" stroke="none" />
    </>
  ),
}

/** The delivery state glyph. */
export const StateIcon = (props: { glyph: StateGlyph; size?: number }) => (
  <Svg size={props.size ?? 12}>{statePaths[props.glyph]()}</Svg>
)

const styles = stylex.create({
  icon: { flexShrink: 0, display: "block" },
})
