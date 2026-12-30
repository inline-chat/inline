/**
 * What a document row has more of when its file is a sound (Mac
 * `DocumentView`): play in the icon's place, and while it is in use, how far
 * it is in place of its size and a thin timeline under that. The row keeps
 * its size throughout. Playback is `voice-playback.ts`'s, as for a voice
 * note; the file comes to the device when it is played.
 */

import { formatDuration } from "@inline/chat-ui"
import type { MediaContent } from "@inline/core-protocol"
import { sx } from "@inline/ui/solid"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { radius } from "@inline/ui/tokens/radius.stylex"
import * as stylex from "@stylexjs/stylex"
import { createMemo, Show } from "solid-js"
import { RetryIcon } from "./icons"
import { keyedFraction, PlayPause, pointedFraction, SpeedButton } from "./player-controls"
import type { RowContent } from "./row-content"
import { constantSource, type MediaOwner } from "./sources"
import { Ring } from "./TransferViews"
import type { VoiceNote } from "./voice-playback"

const noSource = constantSource({ status: "pending" })

/** A row's sound: the player as this file sees it. Its functions are for JSX and handlers. `sound`: whether the file is one that plays. */
export function createAudioFile(
  props: { readonly raw: MediaContent; readonly ctx: RowContent; readonly owner?: MediaOwner | undefined },
  sound: () => boolean,
) {
  const source = createMemo(() =>
    sound() && props.raw.kind === "document" ? props.ctx.env.sources.voice(props.raw.document, props.owner) : noSource,
  )
  const player = () => props.ctx.env.playback
  const row = createMemo(() => (sound() ? player().row(props.ctx.rowId) : undefined))
  // The message does not say how long it is: the file does, once it is here.
  const note = (): VoiceNote => ({ key: props.ctx.rowId, source: source(), duration: 0 })
  const status = () => player().statusOf(props.ctx.rowId)
  const position = () => player().positionOf(props.ctx.rowId)
  const duration = () => player().durationOf({ key: props.ctx.rowId, duration: 0 })
  return {
    player,
    status,
    position,
    duration,
    outgoing: () => props.ctx.tone === "outgoing",
    /** Its bytes would not play. */
    refused: () => player().cannotPlay(props.ctx.rowId, undefined),
    /** It plays, is on its way, paused, or did not play. */
    active: () => status() !== "idle",
    playing: () => status() === "playing" || status() === "loading",
    fraction: () => (duration() > 0 ? Math.min(1, position() / duration()) : 0),
    /** How much of the file is here, while it is on its way. */
    received: () => {
      const state = source().state.get()
      return status() === "loading" && state.status === "pending" ? (state.progress ?? 0) : undefined
    },
    /** The same for as long as the row shows the sound. */
    row,
    toggle: () => player().toggle(note()),
    seek: (fraction: number) => player().seek(note(), fraction),
  }
}

type AudioFile = ReturnType<typeof createAudioFile>

export function AudioFileButton(props: { audio: AudioFile; name: string; style?: stylex.StyleXStyles }) {
  const failed = () => props.audio.status() === "failed"
  const label = () => (failed() ? `Couldn’t play ${props.name}. Try again` : `${props.audio.playing() ? "Pause" : "Play"} ${props.name}`)
  return (
    <button
      type="button"
      aria-label={label()}
      title={failed() ? "Try Again" : props.audio.playing() ? "Pause" : "Play"}
      onClick={() => props.audio.toggle()}
      {...sx(styles.button, props.style)}
    >
      <Show when={props.audio.received() !== undefined}>
        <Ring size={36} fraction={props.audio.received() ?? 0} track />
      </Show>
      {failed() ? <RetryIcon /> : <PlayPause playing={props.audio.playing()} />}
    </button>
  )
}

/** How far it is and how long, and the speed. */
export function AudioFileTime(props: { audio: AudioFile }) {
  const text = () => {
    if (props.audio.status() === "failed") return "Couldn’t play"
    const total = props.audio.duration()
    return total > 0 ? `${formatDuration(props.audio.position())} / ${formatDuration(total)}` : formatDuration(props.audio.position())
  }
  return (
    <span {...stylex.attrs(styles.time)}>
      {text()}
      <Show when={props.audio.status() === "playing" || props.audio.status() === "paused"}>
        <SpeedButton playback={props.audio.player()} style={[styles.speed, props.audio.outgoing() && styles.speedOutgoing]} />
      </Show>
    </span>
  )
}

export function AudioFileTimeline(props: { audio: AudioFile }) {
  return (
    <Show when={props.audio.duration() > 0}>
      <span
        role="slider"
        tabindex={0}
        aria-label="Playback position"
        aria-valuemin={0}
        aria-valuemax={Math.round(props.audio.duration())}
        aria-valuenow={Math.round(props.audio.position())}
        aria-valuetext={`${formatDuration(props.audio.position())} of ${formatDuration(props.audio.duration())}`}
        onPointerDown={(event) => event.button === 0 && props.audio.seek(pointedFraction(event))}
        onKeyDown={(event) => {
          const to = keyedFraction(event, props.audio.fraction())
          if (to !== undefined) props.audio.seek(to)
        }}
        {...sx(styles.timeline, props.audio.outgoing() && styles.timelineOutgoing)}
      >
        <span
          {...sx(styles.played, props.audio.outgoing() && styles.playedOutgoing, props.audio.status() === "playing" && styles.moving, dynamic.played(props.audio.fraction()))}
        />
      </span>
    </Show>
  )
}

const styles = stylex.create({
  button: {
    position: "relative",
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
    boxSizing: "border-box",
    inlineSize: "36px",
    blockSize: "36px",
    padding: 0,
    borderStyle: "none",
    borderRadius: radius.pill,
    backgroundColor: color.accent,
    color: color.onAccent,
    cursor: "pointer",
    outline: { default: "none", ":focus-visible": `2px solid ${color.focusRing}` },
    outlineOffset: "2px",
  },
  // As wide as the row is anyway: the bubble keeps its width when the size turns into this.
  time: { display: "flex", alignItems: "baseline", gap: "2px", inlineSize: 0, minInlineSize: "100%", whiteSpace: "nowrap" },
  speed: { inlineSize: "auto", blockSize: "14px", paddingInline: "4px", fontSize: font.sizeCaption, lineHeight: 1 },
  speedOutgoing: { color: "inherit" },
  // Under the text, in room the row has anyway.
  timeline: {
    position: "absolute",
    insetInline: 0,
    insetBlockEnd: "-5px",
    blockSize: "2px",
    borderRadius: radius.pill,
    backgroundColor: `color-mix(in srgb, ${color.secondaryLabel} 30%, transparent)`,
    cursor: "pointer",
    touchAction: "none",
    outline: { default: "none", ":focus-visible": `2px solid ${color.focusRing}` },
    outlineOffset: "2px",
    "::before": { content: "''", position: "absolute", insetBlock: "-4px", insetInline: 0 },
  },
  timelineOutgoing: { backgroundColor: `color-mix(in srgb, ${color.onAccent} 35%, transparent)` },
  played: {
    position: "absolute",
    insetBlock: 0,
    insetInlineStart: 0,
    borderRadius: radius.pill,
    backgroundColor: color.accent,
    pointerEvents: "none",
  },
  playedOutgoing: { backgroundColor: color.onAccent },
  // The player says where it is about four times a second.
  moving: { transitionProperty: "inline-size", transitionDuration: "250ms", transitionTimingFunction: "linear" },
})

const dynamic = stylex.create({
  played: (fraction: number) => ({ inlineSize: `${(fraction * 100).toFixed(2)}%` }),
})
