/** What a sound's row and the small player share: the play button's glyph, the speed, and where a press or a key on a timeline goes. */

import { createModel } from "@inline/reactive/solid"
import { ContextMenuController } from "@inline/ui"
import { keepFocus, MenuContent } from "@inline/ui/solid"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { motion } from "@inline/ui/tokens/motion.stylex"
import { radius } from "@inline/ui/tokens/radius.stylex"
import * as stylex from "@stylexjs/stylex"
import { PLAYBACK_RATES, type VoicePlayback } from "./voice-playback"

const isRtl = (element: Element): boolean => getComputedStyle(element).direction === "rtl"

/** Where along the timeline the pointer is, 0 to 1. */
export const pointedFraction = (event: PointerEvent & { readonly currentTarget: Element }): number => {
  const rect = event.currentTarget.getBoundingClientRect()
  if (rect.width <= 0) return Number.NaN
  return isRtl(event.currentTarget) ? (rect.right - event.clientX) / rect.width : (event.clientX - rect.left) / rect.width
}

/** Where a key takes a timeline that is at `now`; undefined for a key it does not use. */
export const keyedFraction = (event: KeyboardEvent & { readonly currentTarget: Element }, now: number): number | undefined => {
  const forward = isRtl(event.currentTarget) ? "ArrowLeft" : "ArrowRight"
  const to =
    event.key === "Home"
      ? 0
      : event.key === "End"
        ? 1
        : event.key === "ArrowRight" || event.key === "ArrowLeft"
          ? now + (event.key === forward ? 0.05 : -0.05)
          : undefined
  if (to !== undefined) event.preventDefault()
  return to
}

/** One shape with the same corners in both, so play turns into pause (Mac `VoiceMessageGlyphLayer`). */
export function PlayPause(props: { playing: boolean; size?: number }) {
  return (
    <svg width={props.size ?? 18} height={props.size ?? 18} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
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

/** The speed, in one line of a fixed width: "1x", "1.25x". A click offers the others (Mac `speedMenu`). */
export function SpeedButton(props: { playback: VoicePlayback; style?: stylex.StyleXStyles }) {
  const menu = createModel(
    () =>
      new ContextMenuController({
        label: "Playback speed",
        items: () =>
          PLAYBACK_RATES.map((rate) => ({
            type: "radio" as const,
            id: String(rate),
            label: `${rate}x`,
            checked: props.playback.rate.get() === rate,
            onSelect: () => props.playback.setRate(rate),
          })),
      }),
  )
  return (
    <>
      <button
        type="button"
        aria-haspopup="menu"
        aria-label={`Playback speed, ${props.playback.rate.get()}x`}
        title="Playback speed"
        onMouseDown={keepFocus}
        onClick={(event) => menu.toggleFrom(event.currentTarget, { keyboard: event.detail === 0 })}
        {...stylex.attrs(styles.speed, props.style)}
      >
        {props.playback.rate.get()}x
      </button>
      <MenuContent menu={menu.menu} />
    </>
  )
}

const TOUCH = "@media (pointer: coarse)"

const styles = stylex.create({
  speed: {
    position: "relative",
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
    boxSizing: "border-box",
    inlineSize: "38px",
    blockSize: "20px",
    padding: 0,
    borderStyle: "none",
    borderRadius: radius.control,
    backgroundColor: { default: "transparent", ":hover": color.controlHover, ":active": color.controlPressed },
    color: color.secondaryLabel,
    fontFamily: "inherit",
    fontSize: font.sizeSubheadline,
    fontWeight: font.weightMedium,
    fontVariantNumeric: "tabular-nums",
    cursor: "pointer",
    outline: { default: "none", ":focus-visible": `2px solid ${color.focusRing}` },
    "::before": { content: "''", position: "absolute", inset: { default: "-3px 0", [TOUCH]: "-10px -3px" } },
  },
  glyph: {
    transitionProperty: "d",
    transitionDuration: motion.durationNormal,
    transitionTimingFunction: motion.easeStandard,
  },
})
