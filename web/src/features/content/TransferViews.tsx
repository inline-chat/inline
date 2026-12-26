/**
 * Files on their way, drawn where their message already is: a round control
 * over a photo or video or in a document's icon slot, or the Download button
 * itself. Each has a ring for how far it is and stops it when pressed (the
 * Mac's words, `MessageView` and `DocumentView`). Absolutely positioned or
 * of the slot's fixed size, so the row never changes height when one starts,
 * progresses or ends.
 *
 * An upload's progress comes from its own resource (`UploadSource.state`)
 * and a download's from the session's list (`RowDownloads`), never from the
 * row: progress would churn rows.
 */

import type { MediaContent, MessageRowId, MessageState } from "@inline/core-protocol"
import { attach } from "@inline/reactive/solid"
import { IconButton, sx } from "@inline/ui/solid"
import { color } from "@inline/ui/tokens/color.stylex"
import { motion } from "@inline/ui/tokens/motion.stylex"
import { radius } from "@inline/ui/tokens/radius.stylex"
import type { JSX } from "@solidjs/web"
import * as stylex from "@stylexjs/stylex"
import { Show } from "solid-js"
import type { DownloadProgress, RowDownloads } from "./env"
import { CancelIcon, DownloadIcon, RetryIcon } from "./icons"
import type { UploadSource } from "./sources"
import { downloadFraction, uploadFraction } from "./transfer"

type Slot = "media" | "file"

/** A send's upload: a ring with "Cancel Upload" while the row is sending, "Resend" once it failed. */
export function UploadOverlay(props: {
  upload: UploadSource
  /** The row's state: sending shows the ring and cancel, failed shows resend. */
  state: MessageState
  /** `media`: centered over a photo or video. `file`: fills a document's 36 px icon slot. */
  variant: Slot
  /** What is uploading, for the controls' names ("photo", "file"). */
  noun: string
}) {
  return (
    // Keyed on the upload: its part holds the progress while this element shows it.
    <Show when={props.upload} keyed>
      {(upload) => (
        <span ref={attach(upload.part)} {...stylex.attrs(props.variant === "media" ? styles.mediaLayer : styles.fileSlot)}>
          {props.state === "failed" ? (
            <RoundControl slot={props.variant} label={`Resend ${props.noun}`} title="Resend" onPress={() => upload.resend()}>
              <RetryIcon />
            </RoundControl>
          ) : (
            <RoundControl
              slot={props.variant}
              label={`Cancel upload of ${props.noun}`}
              title="Cancel Upload"
              progress={{ label: `Uploading ${props.noun}`, fraction: uploadFraction(upload.state.get()) }}
              onPress={() => upload.cancel()}
            >
              <CancelIcon size={14} />
            </RoundControl>
          )}
        </span>
      )}
    </Show>
  )
}

/** Over a photo or video being saved. */
export function DownloadOverlay(props: { progress: DownloadProgress; noun: string; onCancel: () => void }) {
  return (
    <span {...stylex.attrs(styles.mediaLayer)}>
      <RoundControl
        slot="media"
        label={`Cancel download of ${props.noun}`}
        title="Cancel Download"
        progress={{ label: `Downloading ${props.noun}`, fraction: downloadFraction(props.progress) }}
        onPress={() => props.onCancel()}
      >
        <CancelIcon size={14} />
      </RoundControl>
    </span>
  )
}

/**
 * A file's Download, which stops it while it is on its way: one button for
 * both, so keyboard focus stays on it.
 */
export function DownloadButton(props: {
  /** Without it, the button is disabled. */
  downloads: RowDownloads | undefined
  rowId: MessageRowId
  media: MediaContent
  /** The file's name as shown. */
  name: string
  style?: stylex.StyleXStyles
}) {
  const progress = () => props.downloads?.progress(props.rowId)
  return (
    <>
      <IconButton
        label={`${progress() ? "Cancel download of" : "Download"} ${props.name}`}
        icon={
          <Show when={progress()} fallback={<DownloadIcon />}>
            {(progress) => (
              <>
                <Ring size={22} fraction={downloadFraction(progress())} track />
                <CancelIcon size={10} />
              </>
            )}
          </Show>
        }
        size="small"
        disabled={!props.downloads}
        onClick={() => {
          if (progress()) props.downloads?.cancel(props.rowId)
          else props.downloads?.start(props.rowId, props.media)
        }}
        style={[styles.ringHost, props.style]}
      />
      <Show when={progress()}>
        {(progress) => <Progress label={`Downloading ${props.name}`} fraction={downloadFraction(progress())} />}
      </Show>
    </>
  )
}

/** The round control in a document's icon slot or over media, with a ring around it while something is on its way. */
function RoundControl(props: {
  slot: Slot
  label: string
  title: string
  progress?: { readonly label: string; readonly fraction: number }
  onPress: () => void
  children: JSX.Element
}) {
  return (
    <>
      <button
        type="button"
        aria-label={props.label}
        title={props.title}
        onClick={(event) => {
          event.stopPropagation()
          props.onPress()
        }}
        {...sx(styles.control, props.slot === "media" ? styles.mediaControl : styles.fileControl)}
      >
        <Show when={props.progress}>
          {(progress) => <Ring size={props.slot === "media" ? 44 : 36} fraction={progress().fraction} />}
        </Show>
        {props.children}
      </button>
      <Show when={props.progress}>{(progress) => <Progress label={progress().label} fraction={progress().fraction} />}</Show>
    </>
  )
}

const RING_WIDTH = 2.5

/** An arc that fills clockwise from the top, just inside a round control of `size`. */
export function Ring(props: { size: number; fraction: number; track?: boolean }) {
  const center = () => props.size / 2
  const r = () => (props.size - RING_WIDTH) / 2 - 1
  const circumference = () => 2 * Math.PI * r()
  return (
    <svg
      width={props.size}
      height={props.size}
      viewBox={`0 0 ${props.size} ${props.size}`}
      fill="none"
      stroke-width={RING_WIDTH}
      aria-hidden="true"
      {...stylex.attrs(styles.ring)}
    >
      {props.track && <circle cx={center()} cy={center()} r={r()} {...stylex.attrs(styles.track)} />}
      <circle
        cx={center()}
        cy={center()}
        r={r()}
        stroke-linecap="round"
        stroke-dasharray={String(circumference())}
        stroke-dashoffset={circumference() * (1 - props.fraction)}
        {...stylex.attrs(styles.arc)}
      />
    </svg>
  )
}

/** The ring's value for assistive technology: a button's own content is not read. */
function Progress(props: { label: string; fraction: number }) {
  return (
    <span
      role="progressbar"
      aria-label={props.label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(props.fraction * 100)}
      {...stylex.attrs(styles.hidden)}
    />
  )
}

const styles = stylex.create({
  mediaLayer: {
    position: "absolute",
    inset: 0,
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    pointerEvents: "none",
  },
  fileSlot: {
    position: "relative",
    display: "inline-flex",
    flexShrink: 0,
    inlineSize: "36px",
    blockSize: "36px",
  },
  control: {
    position: "relative",
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    padding: 0,
    borderStyle: "none",
    borderRadius: radius.pill,
    cursor: "pointer",
    pointerEvents: "auto",
    outline: { default: "none", ":focus-visible": `2px solid ${color.focusRing}` },
    outlineOffset: "2px",
  },
  mediaControl: {
    inlineSize: "44px",
    blockSize: "44px",
    backgroundColor: "rgb(0 0 0 / 0.45)",
    color: color.onAccent,
  },
  fileControl: {
    inlineSize: "36px",
    blockSize: "36px",
    backgroundColor: color.accent,
    color: color.onAccent,
  },
  ringHost: { position: "relative" },
  ring: {
    position: "absolute",
    inset: 0,
    transform: "rotate(-90deg)",
  },
  track: { stroke: "currentColor", opacity: 0.25 },
  arc: {
    stroke: "currentColor",
    transitionProperty: "stroke-dashoffset",
    transitionDuration: motion.durationSlow,
    transitionTimingFunction: motion.easeOut,
  },
  hidden: {
    position: "absolute",
    inlineSize: "1px",
    blockSize: "1px",
    overflow: "hidden",
    clipPath: "inset(50%)",
    whiteSpace: "nowrap",
  },
})
