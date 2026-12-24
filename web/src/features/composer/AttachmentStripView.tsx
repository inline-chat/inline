/**
 * The attachment strip above the editor: thumbnails for images, rows for
 * files, progress, retry and remove, and a line saying what was refused.
 * Its own chunk (`strip-chunk.ts`), loaded when the first file is added;
 * `AttachmentStrip` (in `AttachmentStrip.tsx`, first frame) renders it once
 * it is here. Renders `ComposerAttachments` (framework-free); nothing here
 * holds state that matters.
 *
 * Mac reference: `apple/InlineMac/Views/Compose/ComposeAttachments.swift`
 * (images as thumbnails, files as rows, a remove control on each).
 */

import { CloseIcon, IconButton, sx } from "@inline/ui/solid"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { motion } from "@inline/ui/tokens/motion.stylex"
import { radius } from "@inline/ui/tokens/radius.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import * as stylex from "@stylexjs/stylex"
import { For, Show } from "solid-js"
import { displayFileName } from "../content/file-name"
import type { AttachmentStatus, ComposerAttachments, PendingAttachment } from "./attachments"
import { FileIcon, RetryIcon } from "./attachment-icons"

const CHIP = 64

/** Pending attachments, then a line saying what was refused. Renders nothing when both are empty. */
export function AttachmentStripView(props: { attachments: ComposerAttachments }) {
  const items = () => props.attachments.items.get()
  const notice = () => props.attachments.notice.get()
  return (
    <Show when={items().length > 0 || notice() !== null}>
      <div {...stylex.attrs(styles.region)} onMouseDown={(event) => event.stopPropagation()}>
        <Show when={items().length > 0}>
          <ul aria-label="Attachments" {...stylex.attrs(styles.strip)}>
            <For each={items()} keyed={(item) => item.id}>
              {(item) => <AttachmentChip item={item()} attachments={props.attachments} />}
            </For>
          </ul>
        </Show>
        <Show when={notice()}>
          {(text) => (
            <div role="alert" {...stylex.attrs(styles.notice)}>
              <span {...stylex.attrs(styles.noticeText)}>{text()}</span>
              <IconButton
                size="small"
                label="Dismiss"
                icon={<CloseIcon size={10} />}
                onClick={() => props.attachments.dismissNotice()}
              />
            </div>
          )}
        </Show>
      </div>
    </Show>
  )
}

const statusText = (status: AttachmentStatus): string => {
  switch (status.phase) {
    case "staging":
      return "Preparing…"
    case "uploading":
      return `Uploading ${Math.round(status.fraction * 100)}%`
    case "uploaded":
      return ""
    case "failed":
      return status.message
  }
}

function AttachmentChip(props: { item: PendingAttachment; attachments: ComposerAttachments }) {
  const status = () => props.item.status.get()
  // A picture of it: the image itself, or a video's poster frame once the probe made one.
  const picture = () =>
    props.item.kind === "image" ? props.item.thumbnailUrl : props.item.kind === "video" ? props.item.posterUrl.get() : undefined
  const failed = () => status().phase === "failed"
  const busy = () => status().phase === "staging" || status().phase === "uploading"
  const detail = () => statusText(status())
  const fraction = () => {
    const current = status()
    return current.phase === "uploading" ? current.fraction : 0
  }
  // Shown without bidi controls (a dropped `invoice\u202Efdp.exe` reads as is) and in its own isolated element.
  const fileName = () => displayFileName(props.item.fileName)
  return (
    <li
      title={failed() ? `${fileName()}: ${detail()}` : fileName()}
      {...sx(styles.chip, picture() !== undefined ? styles.imageChip : styles.fileChip, failed() && styles.failedChip)}
    >
      <Show
        when={picture()}
        fallback={
          <>
            <span aria-hidden="true" {...stylex.attrs(styles.fileIcon)}>
              <FileIcon size={16} />
            </span>
            <span {...stylex.attrs(styles.fileText)}>
              <span dir="auto" {...stylex.attrs(styles.fileName)}>
                {fileName()}
              </span>
              <span {...sx(styles.fileMeta, failed() && styles.failedText)}>{detail() || props.item.sizeText}</span>
            </span>
          </>
        }
      >
        {(url) => (
          <>
            <img src={url()} alt={fileName()} draggable={false} decoding="async" {...stylex.attrs(styles.thumbnail)} />
            <Show when={props.item.kind === "video"}>
              <span aria-hidden="true" {...stylex.attrs(styles.playMark)}>
                <svg width={10} height={10} viewBox="0 0 10 10" fill="currentColor">
                  <path d="M2.5 1.5v7l6-3.5z" />
                </svg>
              </span>
            </Show>
          </>
        )}
      </Show>
      <Show when={picture() !== undefined && busy()}>
        <span
          role="progressbar"
          aria-label={`Uploading ${fileName()}`}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(fraction() * 100)}
          {...stylex.attrs(styles.ringLayer)}
        >
          <MiniRing fraction={fraction()} />
        </span>
      </Show>
      <Show when={failed()}>
        <button
          type="button"
          aria-label={`Try ${fileName()} again`}
          title={detail()}
          onClick={() => props.attachments.retry(props.item.id)}
          {...sx(styles.retry, picture() !== undefined ? styles.retryOverImage : styles.retryInline)}
        >
          <RetryIcon size={12} />
        </button>
      </Show>
      <button
        type="button"
        aria-label={`Remove ${fileName()}`}
        title="Remove"
        onClick={() => props.attachments.remove(props.item.id)}
        {...stylex.attrs(styles.remove)}
      >
        <CloseIcon size={8} />
      </button>
    </li>
  )
}

const RING_SIZE = 24
const RING_RADIUS = 9.5
const CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS

/** A small progress ring; never empty while something is happening. */
function MiniRing(props: { fraction: number }) {
  const fraction = () => Math.max(0.04, Math.min(1, props.fraction))
  return (
    <svg
      width={RING_SIZE}
      height={RING_SIZE}
      viewBox={`0 0 ${RING_SIZE} ${RING_SIZE}`}
      aria-hidden="true"
     
      {...stylex.attrs(styles.ring)}
    >
      <circle cx={12} cy={12} r={RING_RADIUS} fill="none" stroke-width={2.5} {...stylex.attrs(styles.ringTrack)} />
      <circle
        cx={12}
        cy={12}
        r={RING_RADIUS}
        fill="none"
        stroke-width={2.5}
        stroke-linecap="round"
        stroke-dasharray={String(CIRCUMFERENCE)}
        stroke-dashoffset={CIRCUMFERENCE * (1 - fraction())}
        {...stylex.attrs(styles.ringArc)}
      />
    </svg>
  )
}

const styles = stylex.create({
  region: {
    display: "flex",
    flexDirection: "column",
    gap: space.xs,
    paddingBlockStart: space.sm,
    paddingInline: space.sm,
    minInlineSize: 0,
    cursor: "default",
  },
  strip: {
    display: "flex",
    gap: space.sm,
    margin: 0,
    padding: 0,
    listStyle: "none",
    overflowX: "auto",
    overflowY: "hidden",
    overscrollBehaviorX: "contain",
    scrollbarWidth: "thin",
    minInlineSize: 0,
  },
  chip: {
    position: "relative",
    flexShrink: 0,
    boxSizing: "border-box",
    blockSize: `${CHIP}px`,
    borderRadius: radius.control,
    overflow: "hidden",
    backgroundColor: color.controlTrack,
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: { default: color.separator, "@media (forced-colors: active)": "CanvasText" },
  },
  imageChip: { inlineSize: `${CHIP}px` },
  fileChip: {
    display: "flex",
    alignItems: "center",
    gap: space.sm,
    minInlineSize: "150px",
    maxInlineSize: "220px",
    paddingInlineStart: space.sm,
    paddingInlineEnd: "24px",
  },
  failedChip: { borderColor: color.red },
  thumbnail: { display: "block", inlineSize: "100%", blockSize: "100%", objectFit: "cover" },
  // A video's mark over its poster, in a corner so the upload ring stays clear.
  playMark: {
    position: "absolute",
    insetInlineStart: "4px",
    insetBlockEnd: "4px",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    inlineSize: "16px",
    blockSize: "16px",
    borderRadius: "999px",
    color: "#fff",
    backgroundColor: "rgb(0 0 0 / 0.5)",
  },
  fileIcon: {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
    inlineSize: "32px",
    blockSize: "32px",
    borderRadius: radius.pill,
    backgroundColor: color.accent,
    color: color.onAccent,
  },
  fileText: { display: "flex", flexDirection: "column", minInlineSize: 0, gap: "2px" },
  fileName: {
    fontSize: font.sizeCallout,
    fontWeight: font.weightMedium,
    whiteSpace: "nowrap",
    overflow: "hidden",
    textOverflow: "ellipsis",
  },
  fileMeta: {
    fontSize: font.sizeFootnote,
    color: color.secondaryLabel,
    whiteSpace: "nowrap",
    overflow: "hidden",
    textOverflow: "ellipsis",
    fontVariantNumeric: "tabular-nums",
  },
  failedText: { color: color.red },
  ringLayer: {
    position: "absolute",
    inset: 0,
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: "rgb(0 0 0 / 0.25)",
    color: "white",
    pointerEvents: "none",
  },
  ring: { transform: "rotate(-90deg)" },
  ringTrack: { stroke: "rgb(255 255 255 / 0.35)" },
  ringArc: {
    stroke: "currentColor",
    transitionProperty: "stroke-dashoffset",
    transitionDuration: motion.durationSlow,
    transitionTimingFunction: motion.easeOut,
  },
  retry: {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    inlineSize: "24px",
    blockSize: "24px",
    padding: 0,
    borderStyle: "none",
    borderRadius: radius.pill,
    backgroundColor: color.red,
    color: "white",
    cursor: "pointer",
    outline: { default: "none", ":focus-visible": `2px solid ${color.focusRing}` },
    outlineOffset: "2px",
  },
  retryOverImage: {
    position: "absolute",
    insetBlockStart: "50%",
    insetInlineStart: "50%",
    transform: "translate(-50%, -50%)",
  },
  retryInline: { flexShrink: 0, marginInlineStart: "auto" },
  remove: {
    position: "absolute",
    insetBlockStart: "4px",
    insetInlineEnd: "4px",
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    inlineSize: "16px",
    blockSize: "16px",
    padding: 0,
    borderStyle: "none",
    borderRadius: radius.pill,
    backgroundColor: "rgb(0 0 0 / 0.55)",
    color: "white",
    cursor: "pointer",
    outline: { default: "none", ":focus-visible": `2px solid ${color.focusRing}` },
    outlineOffset: "1px",
  },
  notice: {
    display: "flex",
    alignItems: "center",
    gap: space.sm,
    minInlineSize: 0,
    fontSize: font.sizeCallout,
    color: color.red,
  },
  noticeText: { flexGrow: 1, minInlineSize: 0 },
})
