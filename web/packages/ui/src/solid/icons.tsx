/**
 * The few glyphs the primitives need, as inline SVG in `currentColor`.
 * Icons beyond these are the app's choice; this file is not an icon set.
 */

import * as stylex from "@stylexjs/stylex"
import type { JSX } from "@solidjs/web"

type IconProps = { size?: number; style?: stylex.StyleXStyles }

const Svg = (props: IconProps & { children: JSX.Element }) => (
  <svg
    width={props.size ?? 16}
    height={props.size ?? 16}
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    stroke-width={1.6}
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
    {...stylex.attrs(styles.icon, props.style)}
  >
    {props.children}
  </svg>
)

export const CheckIcon = (props: IconProps) => (
  <Svg {...props}>
    <path d="M3.5 8.5l3 3 6-7" />
  </Svg>
)

/** Points to the inline end; mirrored in right to left. */
export const ChevronIcon = (props: IconProps) => (
  <Svg {...props} style={[styles.mirror, props.style]}>
    <path d="M6 3.5L10.5 8 6 12.5" />
  </Svg>
)

export const ChevronDownIcon = (props: IconProps) => (
  <Svg {...props}>
    <path d="M3.5 6l4.5 4.5L12.5 6" />
  </Svg>
)

export const CloseIcon = (props: IconProps) => (
  <Svg {...props}>
    <path d="M4 4l8 8M12 4l-8 8" />
  </Svg>
)

export const DotIcon = (props: IconProps) => (
  <Svg {...props}>
    <circle cx="8" cy="8" r="2.5" fill="currentColor" stroke="none" />
  </Svg>
)

/** A thread: a speech bubble with its tail in the middle. */
export const ThreadIcon = (props: IconProps) => (
  <Svg {...props}>
    <path
      fill="currentColor"
      stroke="none"
      d="M5.5 1.8h5a4.6 4.6 0 0 1 4.6 4.6v1.5a4.6 4.6 0 0 1-4.6 4.6h-.35l-1.42 2.1a.88.88 0 0 1-1.46 0l-1.42-2.1H5.5A4.6 4.6 0 0 1 .9 7.9V6.4a4.6 4.6 0 0 1 4.6-4.6z"
    />
  </Svg>
)

/** A thread that answers a message; mirrored in right to left. */
export const ReplyThreadIcon = (props: IconProps) => (
  <Svg {...props} style={[styles.mirror, props.style]}>
    <path stroke-width={2} d="M2.6 3v4.3a2.6 2.6 0 0 0 2.6 2.6h7.6M9.9 6.7l3.2 3.2-3.2 3.2" />
  </Svg>
)

const styles = stylex.create({
  icon: { flexShrink: 0, display: "block" },
  mirror: { transform: { default: null, ":dir(rtl)": "scaleX(-1)" } },
})
