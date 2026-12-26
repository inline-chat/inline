/**
 * Small glyphs for message content, drawn as inline SVG elements (never HTML
 * strings). They take the current text color and are hidden from assistive
 * technology; the control around them carries the name.
 */

import type { ApprovalBlock, CalloutBlock, DisclosureBlock, FileIcon } from "@inline/chat-ui"
import type { JSX } from "@solidjs/web"

const Svg = (props: { size?: number; children: JSX.Element; viewBox?: string; line?: number }) => (
  <svg
    width={props.size ?? 16}
    height={props.size ?? 16}
    viewBox={props.viewBox ?? "0 0 16 16"}
    fill="none"
    stroke="currentColor"
    stroke-width={props.line ?? 1.5}
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    {props.children}
  </svg>
)

export const PlayIcon = (props: { size?: number }) => (
  <Svg size={props.size}>
    <path d="M5 3.2v9.6L12.6 8z" fill="currentColor" stroke="none" />
  </Svg>
)

export const DownloadIcon = () => (
  <Svg>
    <path d="M8 2.5v8M4.8 7.6 8 10.8l3.2-3.2M3 13.2h10" />
  </Svg>
)

export const RetryIcon = () => (
  <Svg>
    <path d="M12.8 8a4.8 4.8 0 1 1-1.5-3.5M12.8 2.6v2.9H9.9" />
  </Svg>
)

export const CancelIcon = (props: { size?: number }) => (
  <Svg size={props.size}>
    <path d="M4.5 4.5l7 7M11.5 4.5l-7 7" />
  </Svg>
)

export const CopyIcon = (props: { size?: number }) => (
  <Svg size={props.size}>
    <rect x="5.5" y="5.5" width="8" height="8" rx="1.6" />
    <path d="M10.5 5.5V3.9c0-.8-.6-1.4-1.4-1.4H3.9c-.8 0-1.4.6-1.4 1.4v5.2c0 .8.6 1.4 1.4 1.4h1.6" />
  </Svg>
)

export const CheckIcon = (props: { size?: number }) => (
  <Svg size={props.size}>
    <path d="m3.5 8.5 3 3 6-7" />
  </Svg>
)

export const ChevronIcon = () => (
  <Svg size={12} viewBox="0 0 12 12">
    <path d="m4.5 2.5 3.5 3.5-3.5 3.5" />
  </Svg>
)

export const ExternalIcon = () => (
  <Svg size={12} viewBox="0 0 12 12">
    <path d="M4.5 2.5h5v5M9.5 2.5 3 9" />
  </Svg>
)

export const ImageOffIcon = () => (
  <Svg size={20}>
    <rect x="2" y="3" width="12" height="10" rx="1.6" />
    <path d="m2.5 11 3.2-3.2 2.4 2.4 1.6-1.6 3.8 3.4M2 2l12 12" />
  </Svg>
)

// Agents' glyphs, after the Mac's symbols (named beside each).

const terminal = () => (
  <>
    <rect x="1.7" y="2.9" width="12.6" height="10.2" rx="2.2" />
    <path d="m4.6 6 2.1 2-2.1 2M8.4 10.2h2.8" />
  </>
)
const tools = () => (
  <>
    <path d="M13.3 4.6 11.5 6.4 9.8 6.1 9.5 4.5l1.8-1.8a3.1 3.1 0 0 0-4 4L2.7 11.3a1.35 1.35 0 0 0 1.9 1.9l4.6-4.6a3.1 3.1 0 0 0 4.1-4z" />
  </>
)
const globe = () => (
  <>
    <circle cx="8" cy="8" r="5.9" />
    <ellipse cx="8" cy="8" rx="2.6" ry="5.9" />
    <path d="M2.3 8h11.4" />
  </>
)
const page = () => <path d="M8.9 1.9H5.2a1.5 1.5 0 0 0-1.5 1.5v9.2a1.5 1.5 0 0 0 1.5 1.5h5.6a1.5 1.5 0 0 0 1.5-1.5V5.3zM8.9 1.9v2.4a1 1 0 0 0 1 1h2.4" />
const magnifier = () => <path d="M11.3 6.9a4.4 4.4 0 1 1-8.8 0 4.4 4.4 0 0 1 8.8 0zM10.1 10.1l3.5 3.5" />

const activityPaths: Partial<Record<NonNullable<DisclosureBlock["activity"]>, () => JSX.Element>> = {
  // brain
  reasoning: () => (
    <path d="M8 3.7a1.9 1.9 0 0 0-3.7-.4 2 2 0 0 0-1.7 2.9 2.2 2.2 0 0 0 0 3.6 2 2 0 0 0 1.7 2.9A1.9 1.9 0 0 0 8 12.3zM8 3.7a1.9 1.9 0 0 1 3.7-.4 2 2 0 0 1 1.7 2.9 2.2 2.2 0 0 1 0 3.6 2 2 0 0 1-1.7 2.9A1.9 1.9 0 0 1 8 12.3M5.9 6.3c.3.7 1 1.1 2.1 1.1M10.1 9.3c-.3-.6-1-.9-2.1-.9" />
  ),
  explore: magnifier,
  search: magnifier,
  // doc.text
  read: () => (
    <>
      {page()}
      <path d="M6 8.2h4M6 10.7h4" />
    </>
  ),
  // square.and.pencil
  edit: () => (
    <path d="M8.3 3.2H4.6a2.2 2.2 0 0 0-2.2 2.2v6a2.2 2.2 0 0 0 2.2 2.2h6a2.2 2.2 0 0 0 2.2-2.2V7.7M12 2.3a1.15 1.15 0 0 1 1.7 1.7L8.3 9.4l-2.2.5.5-2.2z" />
  ),
  // trash
  delete: () => (
    <path d="M2.8 4.3h10.4M6.2 4.3V3.1a1 1 0 0 1 1-1h1.6a1 1 0 0 1 1 1v1.2M4 4.3l.6 8.1a1.5 1.5 0 0 0 1.5 1.4h3.8a1.5 1.5 0 0 0 1.5-1.4l.6-8.1M6.7 7l.2 4M9.3 7l-.2 4" />
  ),
  // folder
  move: () => <path d="M1.9 5v6.5A1.7 1.7 0 0 0 3.6 13.2h8.8a1.7 1.7 0 0 0 1.7-1.7V6.2a1.7 1.7 0 0 0-1.7-1.7H8L6.7 3.2a1.2 1.2 0 0 0-.9-.4H3.6A1.7 1.7 0 0 0 1.9 4.5z" />,
  command: terminal,
  web: globe,
  tool: tools,
}

/** What an agent is doing in an activity row; nothing for a kind without a picture. */
export const activityIcon = (activity: DisclosureBlock["activity"]): (() => JSX.Element) | undefined => {
  const path = activity && activityPaths[activity]
  return path && (() => <Svg size={14} line={1.3}>{path()}</Svg>)
}

/** Waiting on somebody (Mac `hand.raised`). */
const hand = () => (
  <path d="M5 8.7V4.2a.95.95 0 0 1 1.9 0v3.2M6.9 7.2V2.9a.95.95 0 0 1 1.9 0v4.3M8.8 7.2V3.6a.95.95 0 0 1 1.9 0v4M10.7 7.6V5.4a.95.95 0 0 1 1.9 0v4.2c0 2.7-1.7 4.5-4.2 4.5-2 0-3.2-.8-4.2-2.7L2.7 8.7c-.5-1 .9-1.8 1.6-.9l.7.9" />
)

const subjectPaths: Record<NonNullable<ApprovalBlock["subject"]>, () => JSX.Element> = {
  command: terminal,
  // doc.badge.plus
  fileChange: () => (
    <>
      {page()}
      <path d="M8 7.4v4M6 9.4h4" />
    </>
  ),
  tool: tools,
  // lock.shield
  permissions: () => (
    <>
      <path d="M8 1.8 13 3.6v4c0 3.1-2 5.3-5 6.6-3-1.3-5-3.5-5-6.6v-4z" />
      <path d="M6 7.5h4v2.9H6zM6.8 7.5V6.3a1.2 1.2 0 0 1 2.4 0v1.2" />
    </>
  ),
  network: globe,
}

export type CardIconName = "plan" | "review" | "task" | "approval" | NonNullable<ApprovalBlock["subject"]>

/** The glyph before an agent card's title. */
export const CardIcon = (props: { name: CardIconName }) => <Svg size={15} line={1.3}>{cardPaths[props.name]()}</Svg>

const cardPaths: Record<CardIconName, () => JSX.Element> = {
  ...subjectPaths,
  approval: hand,
  // list.bullet.clipboard
  plan: () => (
    <>
      <path d="M5.7 3H4.6a1.6 1.6 0 0 0-1.6 1.6v8a1.6 1.6 0 0 0 1.6 1.6h6.8a1.6 1.6 0 0 0 1.6-1.6v-8A1.6 1.6 0 0 0 11.4 3h-1.1" />
      <rect x="5.7" y="1.7" width="4.6" height="2.5" rx="1" />
      <path d="M5.6 7.4h.1M7.7 7.4h2.7M5.6 10.5h.1M7.7 10.5h2.7" />
    </>
  ),
  // checklist
  review: () => <path d="m1.9 4.3 1.2 1.2 2.2-2.7M1.9 11l1.2 1.2 2.2-2.7M8 4.4h6M8 11.2h6" />,
  // arrow.triangle.branch
  task: () => <path d="M4 13.9V2.1M4 11c0-3.4 1.8-5 5-5h3.8M10.3 3.3 13 6l-2.7 2.7" />,
}

const filled = (shape: () => JSX.Element, mark: string) => () => (
  <Svg size={15} line={1.6}>
    <g fill="currentColor" stroke="none">
      {shape()}
    </g>
    <path d={mark} stroke="#fff" />
  </Svg>
)
const disc = () => <circle cx="8" cy="8" r="6.7" />

/** A callout's sign, in its color with the mark in white. */
export const calloutIcons: Record<CalloutBlock["tone"], () => JSX.Element> = {
  // info.circle.fill
  info: filled(disc, "M8 7.4v3.5M8 4.9v.1"),
  // checkmark.circle.fill
  success: filled(disc, "m5.3 8.3 1.9 1.9 3.5-4.2"),
  // exclamationmark.triangle.fill
  warning: filled(() => <path d="M6.65 2.3a1.56 1.56 0 0 1 2.7 0l5.2 9.3a1.56 1.56 0 0 1-1.35 2.3H2.8a1.56 1.56 0 0 1-1.35-2.3z" />, "M8 5.8v3M8 11.2v.1"),
  // xmark.octagon.fill
  error: filled(() => <path d="M5.5 1.5h5L14.5 5.5v5l-4 4h-5l-4-4v-5z" />, "m5.9 5.9 4.2 4.2M10.1 5.9l-4.2 4.2"),
}

/** How far a step or an activity is. `running` is a spinner, not a glyph. */
export const statusIcons = {
  // circle.dotted
  pending: () => (
    <Svg size={14} line={1.3}>
      <circle cx="8" cy="8" r="5.9" stroke-dasharray="1.9 1.81" />
    </Svg>
  ),
  waiting: () => <Svg size={14} line={1.3}>{hand()}</Svg>,
  done: filled(disc, "m5.3 8.3 1.9 1.9 3.5-4.2"),
  failed: filled(disc, "m5.7 5.7 4.6 4.6M10.3 5.7l-4.6 4.6"),
  // slash.circle
  cancelled: () => (
    <Svg size={14} line={1.3}>
      <circle cx="8" cy="8" r="5.9" />
      <path d="m4.1 11.9 7.8-7.8" />
    </Svg>
  ),
  // minus.circle
  skipped: () => (
    <Svg size={14} line={1.3}>
      <circle cx="8" cy="8" r="5.9" />
      <path d="M5.3 8h5.4" />
    </Svg>
  ),
  // circle
  none: () => (
    <Svg size={14} line={1.3}>
      <circle cx="8" cy="8" r="5.9" />
    </Svg>
  ),
} as const

/** A to-do's box. Its sides are the Mac's: 9.36 with corners of 2 and a line of 1.25, for 13px text. */
export const TaskBox = (props: { checked: boolean }) => (
  <svg viewBox="0 0 10.6 10.6" width="100%" height="100%" fill="none" aria-hidden="true">
    <rect x="0.625" y="0.625" width="9.35" height="9.35" rx="2" stroke="currentColor" stroke-width="1.25" opacity="0.72" />
    {props.checked && (
      <path d="M2.7 5.3 4.65 7.6 8.3 2.9" stroke="currentColor" stroke-width="1.55" stroke-linecap="round" stroke-linejoin="round" />
    )}
  </svg>
)

// Functions, not elements: a Solid element is one DOM node and can sit in one place only.
const filePaths: Record<FileIcon, () => JSX.Element> = {
  pdf: () => <path d="M5 9.5h1.2a1 1 0 0 0 0-2H5v4M8.5 7.5v4h.8a2 2 0 0 0 0-4zM12 11.5v-4h1.6M12 9.5h1.2" stroke-width="1.1" />,
  image: () => (
    <>
      <circle cx="6" cy="6.2" r="1.1" />
      <path d="m3.5 12 3.2-3 2 2 1.6-1.4L13 12" />
    </>
  ),
  video: () => <path d="M6.5 6v4.2L10 8.1z" fill="currentColor" stroke="none" />,
  audio: () => <path d="M6.5 11V5.5l4-1V10M6.5 11a1.2 1.2 0 1 1-2.4 0 1.2 1.2 0 0 1 2.4 0zM10.5 10a1.2 1.2 0 1 1-2.4 0 1.2 1.2 0 0 1 2.4 0z" />,
  archive: () => <path d="M8 3v1.2M8 5.4v1.2M8 7.8V9M7 10.2h2v2H7z" />,
  code: () => <path d="M6.2 5.8 4 8l2.2 2.2M9.8 5.8 12 8l-2.2 2.2" />,
  text: () => <path d="M5 5.5h6M5 8h6M5 10.5h4" />,
  spreadsheet: () => <path d="M4.5 5h7v6.5h-7zM4.5 7.2h7M4.5 9.4h7M7.2 5v6.5" />,
  presentation: () => <path d="M4 5h8v5H4zM8 10v2M6.5 12h3" />,
  document: () => <path d="M5 5.5h6M5 8h6M5 10.5h6" />,
}

/** The glyph inside a document row's circle. */
export const FileKindIcon = (props: { icon: FileIcon }) => <Svg size={18}>{filePaths[props.icon]()}</Svg>
