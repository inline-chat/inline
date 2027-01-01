/**
 * Who has acked a message: a check and their faces in a quiet pill after the
 * time (Mac `MessageAcknowledgementView`). It tints what it stands on, never
 * with the accent, and takes no more height than the time.
 */

import * as stylex from "@stylexjs/stylex"
import type { AckSummary } from "@inline/core-protocol"
import type { UserID } from "@inline/ids"
import { attachCurrent } from "@inline/reactive/solid"
import { Avatar, sx } from "@inline/ui/solid"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { size } from "@inline/ui/tokens/size.stylex"
import { For, Show } from "solid-js"
import { ACK_FACE, type AckArrival, type AckColors, playAckArrival, playAckRemoval } from "./ack-motion"
import { ACK_PILL_ATTRIBUTE, ackFaces, ackLabel } from "./acks"
import type { SenderPresentation } from "./presentation"

/** What the pill stands on: an incoming bubble, the page (it looks the same there), the accent bubble, or a picture or bare emoji. */
export type AckSurface = "plain" | "page" | "accent" | "overlay"

const peaks: Record<AckSurface, AckColors> = {
  plain: { fill: color.label, ink: color.secondaryBubble },
  page: { fill: color.label, ink: color.windowBackground },
  accent: { fill: "#ffffff", ink: color.bubble },
  overlay: { fill: "#ffffff", ink: "#000000" },
}

export function AckPill(props: {
  acks: AckSummary
  arrival: AckArrival | undefined
  surface: AckSurface
  /** Its inline end stays put when it comes or grows: in the viewer's own bubble, and in the minimal style. */
  out: boolean
  viewerId: string | undefined
  personFor: ((userId: UserID) => SenderPresentation | undefined) | undefined
  onClick: (() => void) | undefined
  style?: stylex.StyleXStyles
}) {
  const label = () => ackLabel(props.acks, (userId) => props.personFor?.(userId)?.name, props.viewerId)
  const faces = () => ackFaces(props.acks)
  const arrive = () => {
    const { arrival, surface, out } = props
    return arrival && ((pill: HTMLButtonElement) => playAckArrival(pill, arrival, peaks[surface], out))
  }
  return (
    <button
      ref={attachCurrent<HTMLButtonElement>(arrive)}
      type="button"
      aria-pressed={props.acks.mine ? "true" : "false"}
      aria-label={label()}
      title={label()}
      disabled={!props.onClick}
      {...{ [ACK_PILL_ATTRIBUTE]: "" }}
      onClick={(event) => {
        if (props.acks.mine && props.acks.userIds.length === 1) playAckRemoval(event.currentTarget, props.out)
        props.onClick?.()
      }}
      {...sx(styles.pill, surfaces[props.surface === "page" ? "plain" : props.surface], props.style)}
    >
      <svg viewBox="0 0 10 10" aria-hidden="true" {...stylex.attrs(styles.check)}>
        <path d="M1.7 5.2L4 7.5L8.4 2.6" pathLength="1" />
      </svg>
      <Show
        when={faces().length > 0}
        fallback={
          <span aria-hidden="true" {...stylex.attrs(styles.count)}>
            {props.acks.userIds.length}
          </span>
        }
      >
        <span aria-hidden="true" {...stylex.attrs(styles.faces)}>
          <For each={faces()}>
            {(userId) => {
              const person = () => props.personFor?.(userId)
              return (
                <span {...{ [ACK_FACE]: userId }} {...stylex.attrs(styles.face)}>
                  <Avatar
                    name={person()?.fullName ?? ""}
                    seed={person()?.seed ?? userId}
                    src={person()?.photoUrl}
                    transparent={person()?.photoTransparent}
                    size="tiny"
                  />
                </span>
              )
            }}
          </For>
        </span>
      </Show>
    </button>
  )
}

// The gap cut into a face by the one over it, whose middle is 9px further on: 7.5px around it.
const CUT = "radial-gradient(circle at 15px 6px, transparent 7.25px, #000000 7.75px)"
const CUT_RTL = "radial-gradient(circle at -3px 6px, transparent 7.25px, #000000 7.75px)"

const styles = stylex.create({
  pill: {
    position: "relative",
    display: "inline-flex",
    alignItems: "center",
    flexShrink: 0,
    gap: "1px",
    blockSize: "16px",
    // It stands on the time's line without making it taller.
    marginBlockStart: "-2px",
    marginBlockEnd: "-1px",
    paddingBlock: 0,
    paddingInlineStart: "3px",
    paddingInlineEnd: "2px",
    boxSizing: "border-box",
    borderStyle: "none",
    borderRadius: "8px",
    fontFamily: "inherit",
    userSelect: "none",
    cursor: { default: "pointer", ":disabled": "default" },
    outline: { default: "1px solid transparent", ":focus-visible": `2px solid ${color.focusRing}` },
    outlineOffset: { default: "-1px", ":focus-visible": "1px" },
    // Easier to press than it looks.
    "::before": { content: '""', position: "absolute", inset: { default: "-3px -2px", "@media (pointer: coarse)": "-10px -6px" } },
  },
  check: {
    inlineSize: "10px",
    blockSize: "10px",
    flexShrink: 0,
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 1.5,
    strokeLinecap: "round",
    strokeLinejoin: "round",
    strokeDasharray: 1,
  },
  faces: { display: "inline-flex" },
  face: {
    display: "inline-flex",
    inlineSize: size.avatarTiny,
    marginInlineStart: { default: "-3px", ":first-child": 0 },
    maskImage: { default: CUT, ":dir(rtl)": CUT_RTL, ":last-child": "none" },
  },
  count: {
    minInlineSize: "12px",
    paddingInline: "2px",
    boxSizing: "border-box",
    fontSize: "10px",
    fontWeight: font.weightSemibold,
    fontVariantNumeric: "tabular-nums",
    lineHeight: "16px",
    textAlign: "center",
  },
})

const surfaces = stylex.create({
  plain: {
    backgroundColor: { default: `color-mix(in srgb, ${color.label} 9%, transparent)`, "@media (prefers-contrast: more)": `color-mix(in srgb, ${color.label} 18%, transparent)` },
    color: { default: color.secondaryLabel, "@media (prefers-contrast: more)": color.label },
  },
  accent: { backgroundColor: "rgb(255 255 255 / 0.24)", color: "#ffffff" },
  overlay: { backgroundColor: { default: "rgb(0 0 0 / 0.5)", "@media (prefers-contrast: more)": "rgb(0 0 0 / 0.8)" }, color: "#ffffff" },
})
