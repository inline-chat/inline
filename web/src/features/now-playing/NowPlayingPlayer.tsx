/**
 * The small player (Mac `AudioNowPlayingPill`): what plays while its own
 * message is not on screen. A pill above the sidebar's buttons, or, where
 * the sidebar is hidden, a slim bar under the title strip (`bar`). Play and
 * pause, whose message it is (which opens it), the speed, close, and along its lower
 * edge how far it is. A secondary click offers Show Message and Save Audio.
 */

import { formatDuration } from "@inline/chat-ui"
import { attach, createModel } from "@inline/reactive/solid"
import { ContextMenuController } from "@inline/ui"
import { CloseIcon, keepFocus, MenuContent, sx } from "@inline/ui/solid"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { motion } from "@inline/ui/tokens/motion.stylex"
import { radius } from "@inline/ui/tokens/radius.stylex"
import { size } from "@inline/ui/tokens/size.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import * as stylex from "@stylexjs/stylex"
import { Show } from "solid-js"
import { RetryIcon } from "../content/icons"
import { keyedFraction, PlayPause, pointedFraction, SpeedButton } from "../content/player-controls"
import type { NowPlaying, NowPlayingItem } from "./now-playing"

export function NowPlayingPlayer(props: { model: NowPlaying; bar?: boolean }) {
  return (
    <Show when={props.model.shown.get() ? props.model.item.get() : undefined}>
      {(item) => <Player model={props.model} item={item()} bar={props.bar} />}
    </Show>
  )
}

function Player(props: { model: NowPlaying; item: NowPlayingItem; bar?: boolean | undefined }) {
  const menu = createModel(
    () =>
      new ContextMenuController({
        label: props.item.media.kind === "document" ? "Audio file" : "Voice message",
        items: () => [
          { type: "item", id: "show", label: "Show Message", onSelect: () => props.model.showMessage() },
          { type: "item", id: "save", label: "Save Audio", disabled: !props.model.canSave(), onSelect: () => props.model.save() },
        ],
      }),
  )
  const status = () => props.model.status()
  const playing = () => status() === "playing" || status() === "loading"
  const failed = () => status() === "failed"
  const progress = () => (props.model.duration() > 0 ? Math.min(1, props.model.position() / props.model.duration()) : 0)
  const action = () => (failed() ? "Couldn’t play. Try again" : playing() ? "Pause" : "Play")
  const name = () => `${props.item.title}, ${props.item.detail}`
  const seekTo = (event: PointerEvent & { currentTarget: HTMLElement }) => props.model.seek(pointedFraction(event))
  return (
    <div ref={attach(menu.target)} role="group" aria-label="Now playing" {...sx(styles.player, props.bar ? styles.bar : styles.pill)}>
      <button type="button" aria-label={action()} title={action()} onMouseDown={keepFocus} onClick={() => props.model.toggle()} {...stylex.attrs(styles.button)}>
        {failed() ? <RetryIcon /> : <PlayPause playing={playing()} size={14} />}
      </button>
      <button type="button" title={name()} aria-label={`Show message: ${name()}`} onMouseDown={keepFocus} onClick={() => props.model.showMessage()} {...stylex.attrs(styles.title, props.bar && styles.titleInBar)}>
        <bdi {...stylex.attrs(styles.name)}>{props.item.title}</bdi>
        <bdi {...stylex.attrs(styles.detail)}>{failed() ? "Couldn’t play" : props.item.detail}</bdi>
      </button>
      <SpeedButton playback={props.model.playback} />
      <button type="button" aria-label="Stop and close" title="Close" onMouseDown={keepFocus} onClick={() => props.model.close()} {...stylex.attrs(props.bar ? styles.button : styles.close)}>
        <CloseIcon size={props.bar ? 12 : 9} />
      </button>
      <span aria-hidden="true" {...stylex.attrs(styles.edge)}>
        <span {...sx(styles.played, status() === "playing" && styles.moving, dynamic.played(progress()))} />
      </span>
      <span
        role="slider"
        tabindex={0}
        aria-label="Playback position"
        aria-valuemin={0}
        aria-valuemax={Math.round(props.model.duration())}
        aria-valuenow={Math.round(props.model.position())}
        aria-valuetext={`${formatDuration(props.model.position())} of ${formatDuration(props.model.duration())}`}
        onPointerDown={(event) => {
          if (event.button !== 0) return
          event.currentTarget.setPointerCapture(event.pointerId)
          seekTo(event)
        }}
        onPointerMove={(event) => event.currentTarget.hasPointerCapture(event.pointerId) && seekTo(event)}
        onKeyDown={(event) => {
          const to = keyedFraction(event, progress())
          if (to !== undefined) props.model.seek(to)
        }}
        {...stylex.attrs(styles.seek)}
      />
      <MenuContent menu={menu.menu} />
    </div>
  )
}

const TOUCH = "@media (pointer: coarse)"

const appear = stylex.keyframes({ from: { opacity: 0, transform: "scale(0.86)" }, to: { opacity: 1, transform: "none" } })
const fade = stylex.keyframes({ from: { opacity: 0 }, to: { opacity: 1 } })

const styles = stylex.create({
  player: {
    // The close button shows while the pointer or the focus is in the pill; a finger has no hover.
    "--player-close": { default: "0", ":hover": "1", ":focus-within": "1", [TOUCH]: "1" },
    boxSizing: "border-box",
    display: "flex",
    alignItems: "center",
    flexShrink: 0,
    color: color.label,
    fontFamily: font.familySystem,
    userSelect: "none",
    animationTimingFunction: motion.easeStandard,
  },
  pill: {
    position: "relative",
    gap: space.sm,
    marginBlock: "8px 4px",
    // In line with the list's rows.
    marginInline: space.md,
    paddingBlock: "5px 7px",
    paddingInline: "7px 9px",
    borderRadius: "13px",
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: color.separator,
    backgroundColor: color.control,
    transformOrigin: "bottom",
    animationName: { default: appear, "@media (prefers-reduced-motion: reduce)": fade },
    animationDuration: "180ms",
  },
  // Placed over the room the pane leaves under its title strip, so no pane needs to know of it.
  bar: {
    position: "absolute",
    zIndex: 2,
    insetInline: 0,
    insetBlockStart: size.toolbar,
    blockSize: "36px",
    gap: space.xs,
    paddingInline: space.md,
    borderBlockEndWidth: 1,
    borderBlockEndStyle: "solid",
    borderBlockEndColor: color.separator,
    backgroundColor: color.windowBackground,
    animationName: fade,
    animationDuration: "120ms",
  },
  button: {
    position: "relative",
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
    inlineSize: "24px",
    blockSize: "24px",
    padding: 0,
    borderStyle: "none",
    borderRadius: radius.pill,
    backgroundColor: { default: "transparent", ":hover": color.controlHover, ":active": color.controlPressed },
    color: color.label,
    cursor: "pointer",
    outline: { default: "none", ":focus-visible": `2px solid ${color.focusRing}` },
    "::before": { content: "''", position: "absolute", inset: { default: "-4px", [TOUCH]: "-6px" } },
  },
  title: {
    display: "flex",
    flexDirection: "column",
    alignItems: "stretch",
    flexGrow: 1,
    flexBasis: 0,
    minInlineSize: 0,
    padding: 0,
    borderStyle: "none",
    borderRadius: radius.small,
    backgroundColor: "transparent",
    color: "inherit",
    fontFamily: "inherit",
    textAlign: "start",
    lineHeight: font.lineHeightTight,
    cursor: "pointer",
    outline: { default: "none", ":focus-visible": `2px solid ${color.focusRing}` },
  },
  titleInBar: { flexDirection: "row", alignItems: "baseline", gap: space.sm, paddingBlock: space.xs },
  name: {
    flexShrink: 1,
    minInlineSize: 0,
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    fontSize: font.sizeCallout,
    fontWeight: font.weightMedium,
  },
  detail: {
    // A long chat title gives way before the name does.
    flexShrink: 3,
    minInlineSize: 0,
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    fontSize: font.sizeSubheadline,
    color: color.secondaryLabel,
  },
  close: {
    position: "absolute",
    insetBlockStart: "-6px",
    insetInlineStart: "-6px",
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    inlineSize: "17px",
    blockSize: "17px",
    padding: 0,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: color.separator,
    borderRadius: radius.pill,
    backgroundColor: color.popoverBackground,
    color: { default: color.secondaryLabel, ":hover": color.label },
    cursor: "pointer",
    opacity: "var(--player-close)",
    transitionProperty: "opacity",
    transitionDuration: motion.durationFast,
    outline: { default: "none", ":focus-visible": `2px solid ${color.focusRing}` },
    "::before": { content: "''", position: "absolute", inset: { default: "-3px", [TOUCH]: "-12px" } },
  },
  // Cut by the pill's round corners, as the Mac's.
  edge: {
    position: "absolute",
    inset: 0,
    overflow: "hidden",
    borderRadius: "inherit",
    pointerEvents: "none",
  },
  played: {
    position: "absolute",
    insetInline: 0,
    insetBlockEnd: 0,
    blockSize: "2.5px",
    backgroundColor: color.accent,
    transformOrigin: { default: "left", ":dir(rtl)": "right" },
  },
  // The player says where it is about four times a second.
  moving: { transitionProperty: "transform", transitionDuration: "250ms", transitionTimingFunction: "linear" },
  seek: {
    position: "absolute",
    insetInline: 0,
    insetBlockEnd: { default: "-2px", [TOUCH]: "-6px" },
    blockSize: { default: "9px", [TOUCH]: "14px" },
    cursor: "pointer",
    touchAction: "none",
    borderRadius: radius.small,
    outline: { default: "none", ":focus-visible": `2px solid ${color.focusRing}` },
  },
})

const room = stylex.create({ bar: { "--pane-bar": "36px" } })
/** For a pane with the slim bar: the room its title strip leaves for it (`TitleStrip`). */
export const roomForBar = room.bar

const dynamic = stylex.create({
  played: (fraction: number) => ({ transform: `scaleX(${fraction.toFixed(4)})` }),
})
