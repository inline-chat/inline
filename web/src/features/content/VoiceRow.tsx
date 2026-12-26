/**
 * A voice note in one line: the play button, the waveform, the time (Mac
 * `VoiceMessageView`). In the colors of the text it stands in for. Its row
 * is as wide as its length asks for (`mediaFrame`), so it has its final size
 * in the first frame. Playback is `voice-playback.ts`'s.
 */

import { formatDuration, voiceMetrics, type VoiceRowModel } from "@inline/chat-ui"
import type { MediaContent } from "@inline/core-protocol"
import { attachCurrent } from "@inline/reactive/solid"
import { sx } from "@inline/ui/solid"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { motion } from "@inline/ui/tokens/motion.stylex"
import { radius } from "@inline/ui/tokens/radius.stylex"
import type { JSX } from "@solidjs/web"
import * as stylex from "@stylexjs/stylex"
import { createMemo, Show } from "solid-js"
import { RetryIcon } from "./icons"
import type { RowContent } from "./row-content"
import { constantSource, type MediaOwner, type MediaSource } from "./sources"
import { Ring } from "./TransferViews"
import type { VoiceNote } from "./voice-playback"

const pendingSource: MediaSource = constantSource({ status: "pending" })

export function VoiceRow(props: {
  model: VoiceRowModel & { readonly key: string }
  raw: MediaContent
  ctx: RowContent
  owner?: MediaOwner | undefined
}) {
  const source = createMemo(() => {
    const voice = props.raw.kind === "voice" ? props.raw.voice : undefined
    return voice ? props.ctx.env.sources.voice(voice, props.owner) : pendingSource
  })
  // The player is the list's, not the row's: the note plays on when the row is scrolled away.
  const player = () => props.ctx.env.playback
  const note = (): VoiceNote => ({
    key: props.ctx.rowId,
    source: source(),
    duration: props.model.duration,
    sending: props.owner?.attachmentId !== undefined,
  })
  const status = () => player().statusOf(props.ctx.rowId)
  const position = () => player().positionOf(props.ctx.rowId)
  const duration = () => player().durationOf({ key: props.ctx.rowId, duration: props.model.duration })
  const playing = () => status() === "playing" || status() === "loading"
  const progress = () => (duration() > 0 ? Math.min(1, position() / duration()) : 0)
  const outgoing = () => props.ctx.tone === "outgoing"
  const failed = () => status() === "failed" || (status() === "idle" && source().state.get().status === "failed")
  /** How much of it is here, once it was asked for and while it is on its way. */
  const received = () => {
    const state = source().state.get()
    return status() === "loading" && state.status === "pending" ? state.progress : undefined
  }
  const time = () => {
    if (failed()) return "Failed"
    const fraction = received()
    if (fraction !== undefined) return `${Math.min(99, Math.round(fraction * 100))}%`
    return playing() || position() > 0 ? formatDuration(position()) : props.model.durationText
  }
  const action = () => (failed() ? "Couldn’t play. Try again" : playing() ? "Pause voice message" : "Play voice message")

  const seekFromPointer: JSX.EventHandler<HTMLSpanElement, PointerEvent> = (event) => {
    const rect = event.currentTarget.getBoundingClientRect()
    if (rect.width <= 0) return
    const rtl = getComputedStyle(event.currentTarget).direction === "rtl"
    const fraction = rtl ? (rect.right - event.clientX) / rect.width : (event.clientX - rect.left) / rect.width
    player().seek(note(), fraction)
  }
  const seekFromKey: JSX.EventHandler<HTMLSpanElement, KeyboardEvent> = (event) => {
    const rtl = getComputedStyle(event.currentTarget).direction === "rtl"
    const step = event.key === "ArrowRight" ? (rtl ? -0.05 : 0.05) : event.key === "ArrowLeft" ? (rtl ? 0.05 : -0.05) : 0
    if (event.key === "Home") player().seek(note(), 0)
    else if (event.key === "End") player().seek(note(), 1)
    else if (step !== 0) player().seek(note(), progress() + step)
    else return
    event.preventDefault()
  }

  return (
    <div
      ref={attachCurrent<HTMLDivElement>(() => source().part)}
      data-media-box={props.model.key}
      data-media-kind="voice"
      {...sx(styles.row, outgoing() && styles.rowOutgoing, dynamic.size(props.model.width, props.model.height))}
    >
      <button type="button" aria-label={action()} title={action()} onClick={() => player().toggle(note())} {...stylex.attrs(styles.button)}>
        <Show when={received()}>{(fraction) => <Ring size={24} fraction={fraction()} track />}</Show>
        {failed() ? <RetryIcon /> : <PlayPause playing={playing()} small={received() !== undefined} />}
      </button>
      <span
        role="slider"
        tabindex={0}
        aria-label="Playback position"
        aria-valuemin={0}
        aria-valuemax={Math.round(duration())}
        aria-valuenow={Math.round(position())}
        aria-valuetext={`${formatDuration(position())} of ${formatDuration(duration())}`}
        onPointerDown={seekFromPointer}
        onKeyDown={seekFromKey}
        {...sx(styles.waveform, dynamic.waveform(waveformWidth(props.model.bars.length)))}
      >
        <Bars bars={props.model.bars} style={outgoing() ? styles.toPlayOutgoing : styles.toPlay} />
        <Bars bars={props.model.bars} style={[styles.played, status() === "playing" && styles.moving, dynamic.played(progress())]} />
      </span>
      <span {...sx(styles.time, outgoing() && styles.timeOutgoing)}>{time()}</span>
    </div>
  )
}

const BAR = voiceMetrics.bar
const PITCH = BAR + voiceMetrics.barGap
const HEIGHT = voiceMetrics.waveformHeight
const waveformWidth = (bars: number) => bars * PITCH - voiceMetrics.barGap

/** All bars as one path of round-ended lines. They stay as thick as they are when the row is squeezed. */
function Bars(props: { bars: readonly number[]; style: stylex.StyleXStyles }) {
  const path = createMemo(() =>
    props.bars
      .map((bar, index) => {
        // The round ends are half a bar's width each. Never quite nothing: a line with no length may not be drawn.
        const half = Math.max(0.05, (bar * HEIGHT - BAR) / 2)
        return `M${index * PITCH + BAR / 2} ${(HEIGHT / 2 - half).toFixed(2)}v${(half * 2).toFixed(2)}`
      })
      .join(""),
  )
  return (
    <svg
      viewBox={`0 0 ${waveformWidth(props.bars.length)} ${HEIGHT}`}
      preserveAspectRatio="none"
      aria-hidden="true"
      {...sx(styles.bars, props.style)}
    >
      <path d={path()} stroke="currentColor" stroke-width={BAR} stroke-linecap="round" vector-effect="non-scaling-stroke" />
    </svg>
  )
}

/** One shape with the same corners in both, so play turns into pause (Mac `VoiceMessageGlyphLayer`). */
function PlayPause(props: { playing: boolean; small: boolean }) {
  return (
    <svg width={props.small ? 9 : 18} height={props.small ? 9 : 18} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path
        d={
          props.playing
            ? "M4.5 5.5Q4.5 3.5 6.5 3.5L7.9 3.5Q9.9 3.5 9.9 5.5L9.9 18.5Q9.9 20.5 7.9 20.5L6.5 20.5Q4.5 20.5 4.5 18.5L4.5 5.5ZM14.1 5.5Q14.1 3.5 16.1 3.5L17.5 3.5Q19.5 3.5 19.5 5.5L19.5 18.5Q19.5 20.5 17.5 20.5L16.1 20.5Q14.1 20.5 14.1 18.5L14.1 5.5Z"
            : "M5.2 5.4Q5.2 2.4 7.8 3.89L12.4 6.51Q12.4 6.51 12.4 6.51L12.4 17.49Q12.4 17.49 12.4 17.49L7.8 20.11Q5.2 21.6 5.2 18.6L5.2 5.4ZM12 6.29Q12 6.29 12 6.29L19.4 10.51Q20.7 11.26 20.7 12L20.7 12Q20.7 12.74 19.4 13.49L12 17.71Q12 17.71 12 17.71L12 6.29Z"
        }
        {...stylex.attrs(styles.glyph)}
      />
    </svg>
  )
}

const styles = stylex.create({
  row: {
    display: "flex",
    alignItems: "center",
    maxInlineSize: "100%",
    boxSizing: "border-box",
    color: color.label,
  },
  rowOutgoing: { color: color.onAccent },
  // Easier to hit than it looks. The glyph stands in the first 20px of the row, 10px before the waveform.
  button: {
    position: "relative",
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
    boxSizing: "border-box",
    inlineSize: "24px",
    blockSize: "24px",
    marginInlineStart: "-2px",
    marginInlineEnd: "8px",
    padding: 0,
    borderStyle: "none",
    borderRadius: radius.pill,
    backgroundColor: "transparent",
    color: "inherit",
    cursor: "pointer",
    opacity: { default: 1, ":active": 0.5 },
    outline: { default: "none", ":focus-visible": `2px solid ${color.focusRing}` },
    "::before": { content: "''", position: "absolute", inset: "-6px" },
  },
  glyph: {
    transitionProperty: "d",
    transitionDuration: motion.durationNormal,
    transitionTimingFunction: motion.easeStandard,
  },
  waveform: {
    position: "relative",
    display: "block",
    flexShrink: 1,
    minInlineSize: 0,
    blockSize: "20px",
    marginInlineEnd: "10px",
    cursor: "pointer",
    borderRadius: radius.small,
    outline: { default: "none", ":focus-visible": `2px solid ${color.focusRing}` },
    outlineOffset: "2px",
    touchAction: "none",
    "::before": { content: "''", position: "absolute", insetBlock: "-4px", insetInline: "-4px" },
  },
  bars: {
    position: "absolute",
    inset: 0,
    inlineSize: "100%",
    blockSize: "100%",
    transform: { default: null, ":dir(rtl)": "scaleX(-1)" },
  },
  toPlay: { color: `color-mix(in srgb, ${color.secondaryLabel} 45%, transparent)` },
  toPlayOutgoing: { color: `color-mix(in srgb, ${color.onAccent} 42%, transparent)` },
  played: { color: "inherit" },
  // The player says where it is about four times a second.
  moving: { transitionProperty: "clip-path", transitionDuration: "250ms", transitionTimingFunction: "linear" },
  time: {
    flexShrink: 0,
    marginInlineStart: "auto",
    fontSize: font.sizeSubheadline,
    lineHeight: 1,
    fontVariantNumeric: "tabular-nums",
    color: color.secondaryLabel,
  },
  timeOutgoing: { color: `color-mix(in srgb, ${color.onAccent} 90%, transparent)` },
})

const dynamic = stylex.create({
  size: (width: number, height: number) => ({ inlineSize: `${width}px`, blockSize: `${height}px` }),
  waveform: (width: number) => ({ inlineSize: `${width}px` }),
  played: (fraction: number) => ({ clipPath: `inset(0 ${((1 - fraction) * 100).toFixed(2)}% 0 0)` }),
})
