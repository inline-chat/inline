/**
 * How an Ack arrives, as on the Mac (`AcknowledgementArrival.swift`): the
 * pill springs open from the side that stays put and nods, in full contrast
 * for a moment, while its check is drawn; the faces pop in after it. When
 * somebody joins, a pill that was there swells instead of opening.
 *
 * Only what comes while the row is on the page moves, as with reactions
 * (`reaction-motion.ts`).
 */

import type { AckSummary } from "@inline/core-protocol"
import type { UserID } from "@inline/ids"
import { leaveCopy, popFace } from "./reaction-motion"

export type AckArrival = {
  /** The message's first. */
  readonly enters: boolean
  readonly userIds: ReadonlySet<UserID>
}

export type ShownAcks = {
  readonly acks: AckSummary | undefined
  /** Who came with this change. */
  readonly arrival?: AckArrival
}

const isSame = (a: AckSummary | undefined, b: AckSummary | undefined): boolean =>
  a === b || (a !== undefined && b !== undefined && a.mine === b.mine && a.userIds.join() === b.userIds.join())

/** The Acks to draw after `previous`, and who just came. The first ones a row shows did not. */
export const nextAcks = (previous: ShownAcks | undefined, acks: AckSummary | undefined): ShownAcks => {
  if (!previous) return { acks }
  // The server's answer to the viewer's own Ack says what is shown already: what plays goes on.
  if (isSame(previous.acks, acks)) return previous
  const before = new Set(previous.acks?.userIds)
  const userIds = new Set(acks?.userIds.filter((userId) => !before.has(userId)))
  return userIds.size > 0 ? { acks, arrival: { enters: before.size === 0, userIds } } : { acks }
}

export const ACK_FACE = "data-ack-face"

export type AckColors = {
  /** The pill and its mark at the height of the pop. */
  readonly fill: string
  readonly ink: string
}

const DURATION = 480
const FADE = 160
const smooth = "ease-in-out"
const keyTimes = [0, 0.32, 0.59, 0.8, 1] as const
const nod = [0, -1.7, 1.2, -0.2, 0] as const

const played = new WeakSet<AckArrival>()

/** Play an arrival on its pill, once however often the pill is handed over. `end`: the bubble's inline end stays put. */
export const playAckArrival = (pill: HTMLElement, arrival: AckArrival, colors: AckColors, end: boolean): void => {
  if (played.has(arrival)) return
  played.add(arrival)
  if (typeof pill.animate !== "function") return
  const { enters, userIds } = arrival
  const still = matchMedia("(prefers-reduced-motion: reduce)").matches

  const style = getComputedStyle(pill)
  const rest = { backgroundColor: style.backgroundColor, color: style.color }
  const peak = { backgroundColor: colors.fill, color: colors.ink }
  pill.animate(
    [
      { ...(enters ? peak : rest), offset: 0, easing: smooth },
      { ...peak, offset: 0.16, easing: smooth },
      { ...peak, offset: 0.41, easing: smooth },
      { ...rest, offset: 1 },
    ],
    { duration: still ? FADE : DURATION },
  )
  if (still) {
    if (enters) pill.animate({ opacity: [0, 1] }, { duration: FADE })
    return
  }

  const right = end === (style.direction !== "rtl")
  const scales = enters ? [0.1, 1.21, 0.95, 1.01, 1] : [1, 1.16, 0.95, 1.01, 1]
  // The width as laid out: a pill joined while it moves is measured the same.
  const aside = (right ? 0.5 : -0.5) * pill.offsetWidth * (1 - scales[0]!)
  pill.animate(
    scales.map((scale, index) => ({
      transform: `translate(${index === 0 ? aside : 0}px, ${nod[index]! * (enters ? 1 : 0.57)}px) scale(${scale})`,
      offset: keyTimes[index]!,
      easing: index === 0 ? "cubic-bezier(0.2, 0.6, 0.4, 1)" : smooth,
    })),
    { duration: DURATION },
  )
  const check = pill.querySelector("path")
  if (enters) check?.animate({ strokeDashoffset: [1, 0] }, { duration: 190, delay: 50, easing: "ease-out", fill: "backwards" })
  let delay = enters ? 90 : 0
  for (const face of pill.querySelectorAll(`[${ACK_FACE}]`)) {
    if (!userIds.has(face.getAttribute(ACK_FACE) as UserID)) continue
    popFace(face, delay)
    delay += 30
  }
}

/** The pill of a last Ack the viewer takes back shrinks away where it stood. */
export const playAckRemoval = (pill: HTMLElement, end: boolean): void =>
  leaveCopy(pill, 0.4, `${end === (getComputedStyle(pill).direction !== "rtl") ? "100%" : "0%"} 50%`)
