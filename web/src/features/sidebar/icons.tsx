/** Glyphs the sidebar draws. Decorative: the row's label carries their meaning. */

import * as stylex from "@stylexjs/stylex"

type IconProps = { size?: number; style?: stylex.StyleXStyles }

/** A pin, for a pinned chat with nothing unread (Mac `pin.fill`). */
export function PinIcon(props: IconProps) {
  return (
    <svg width={props.size ?? 12} height={props.size ?? 12} viewBox="0 0 16 16" aria-hidden="true" {...stylex.attrs(props.style)}>
      <path
        fill="currentColor"
        d="M10.6 1.4a1 1 0 0 1 1.4 0l2.6 2.6a1 1 0 0 1 0 1.4l-.9.9a1.5 1.5 0 0 1-1.3.4l-1.7 1.7.3 2.4a1 1 0 0 1-.3.8l-.8.8a.75.75 0 0 1-1.06 0L6.6 10.1 3.3 13.4a.6.6 0 0 1-.85-.85L5.75 9.3 3.5 7.06a.75.75 0 0 1 0-1.06l.8-.8a1 1 0 0 1 .8-.3l2.4.3 1.7-1.7a1.5 1.5 0 0 1 .4-1.3z"
      />
    </svg>
  )
}

/** A heart, for an unseen reaction (Mac `heart.fill`). */
export function HeartIcon(props: IconProps) {
  return (
    <svg width={props.size ?? 9} height={props.size ?? 9} viewBox="0 0 16 16" aria-hidden="true" {...stylex.attrs(props.style)}>
      <path fill="currentColor" d="M8 14.8 2 8.7a3.9 3.9 0 0 1 0-5.6 4.1 4.1 0 0 1 5.7 0l.3.3.3-.3a4.1 4.1 0 0 1 5.7 0 3.9 3.9 0 0 1 0 5.6z" />
    </svg>
  )
}

/** A folder without an emoji (Mac `folder.fill`). */
export function FolderIcon(props: IconProps) {
  return (
    <svg width={props.size ?? 16} height={props.size ?? 16} viewBox="0 0 16 16" aria-hidden="true" {...stylex.attrs(props.style)}>
      <path
        fill="currentColor"
        d="M1.2 4.3c0-1 .8-1.8 1.8-1.8h2.7c.5 0 .9.2 1.3.5l.8.7c.2.2.5.3.8.3H13c1 0 1.8.8 1.8 1.8v.1H1.2zM1.2 6.9h13.6v4.8c0 1-.8 1.8-1.8 1.8H3c-1 0-1.8-.8-1.8-1.8z"
      />
    </svg>
  )
}

/** Shows or hides what is under a row (Mac `chevron.right`, bold). */
export function DisclosureIcon(props: IconProps) {
  return (
    <svg width={props.size ?? 8} height={props.size ?? 8} viewBox="0 0 8 8" aria-hidden="true" {...stylex.attrs(props.style)}>
      <path fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" d="M2.7 1.2 5.6 4 2.7 6.8" />
    </svg>
  )
}

/** A square with a pencil, for "New thread" (Mac `square.and.pencil`). */
export function NewThreadIcon(props: IconProps) {
  return (
    <svg width={props.size ?? 16} height={props.size ?? 16} viewBox="0 0 16 16" fill="none" aria-hidden="true" {...stylex.attrs(props.style)}>
      <path
        stroke="currentColor"
        stroke-width="1.06"
        d="M10.4 3.35H4.7a2.6 2.6 0 0 0-2.6 2.6v5.3a2.6 2.6 0 0 0 2.6 2.6H10a2.6 2.6 0 0 0 2.6-2.6V5.7"
      />
      <path
        fill="currentColor"
        d="m12.5 2.65.85.85-6.15 6.15-1.25.55a.12.12 0 0 1-.16-.16l.56-1.24zM12.85 2.3l.5-.5a.6.6 0 0 1 .85.85l-.5.5z"
      />
    </svg>
  )
}

/** The "unread below" arrow (Mac `arrow.down`). */
export function ArrowDownIcon(props: IconProps) {
  return (
    <svg width={props.size ?? 13} height={props.size ?? 13} viewBox="0 0 16 16" aria-hidden="true" {...stylex.attrs(props.style)}>
      <path
        fill="none"
        stroke="currentColor"
        stroke-width="1.8"
        stroke-linecap="round"
        stroke-linejoin="round"
        d="M8 2.5v11M3.5 9 8 13.5 12.5 9"
      />
    </svg>
  )
}
