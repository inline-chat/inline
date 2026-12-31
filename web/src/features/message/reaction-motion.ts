/**
 * How a reaction arrives, as on the Mac (`ReactionChipButton.playArrival`,
 * `ReactionSpark.swift`): the first of its emoji springs open around the
 * emoji and its face follows; one that others already gave bumps the emoji
 * and pops only the new face or the count. The viewer's own reaction throws
 * off a few specks of the emoji's colors, someone else's on the viewer's
 * message fewer.
 *
 * Only what comes while the row is on the page moves: a row drawn with its
 * reactions stands still. Script animations, not CSS ones, which would play
 * again each time a hidden pane is shown.
 */

import type { ReactionSummary } from "@inline/core-protocol"
import type { UserID } from "@inline/ids"
import { cssColor, emojiPalette, lightened } from "../emoji/palette"
import { orderReactions } from "./reactions"

export type ReactionArrival = {
  /** The first of its emoji on the message, or people joining a reaction that was there. */
  readonly kind: "new" | "joined"
  readonly emoji: string
  /** Who came. Empty when the core did not say. */
  readonly userIds: ReadonlySet<UserID>
}

export type ShownReactions = {
  /** In display order. */
  readonly list: readonly ReactionSummary[]
  /** What came with this change, by emoji. */
  readonly arrivals: ReadonlyMap<string, ReactionArrival>
}

const noArrivals: ReadonlyMap<string, ReactionArrival> = new Map()

/** The reactions to draw after `previous`, and which of them just came. The first ones a row shows did not. */
export const nextReactions = (previous: ShownReactions | undefined, reactions: readonly ReactionSummary[] | undefined): ShownReactions => {
  const list = orderReactions(reactions)
  if (!previous) return { list, arrivals: noArrivals }
  if (previous.list === list) return previous
  const before = new Map(previous.list.map((reaction) => [reaction.emoji, reaction]))
  const arrivals = new Map<string, ReactionArrival>()
  for (const { emoji, count, userIds = [] } of list) {
    const earlier = before.get(emoji)
    const known = new Set(earlier?.userIds)
    const newcomers = new Set(userIds.filter((userId) => !known.has(userId)))
    if (!earlier) arrivals.set(emoji, { kind: "new", emoji, userIds: newcomers })
    else if (earlier.userIds ? newcomers.size > 0 : count > earlier.count) arrivals.set(emoji, { kind: "joined", emoji, userIds: newcomers })
  }
  return { list, arrivals: arrivals.size > 0 ? arrivals : noArrivals }
}

// ---------------------------------------------------------------------------
// Springs

type Timing = { readonly easing: string; readonly duration: number }

/** A spring (Mac `SpringPop.Spring`) as a `linear()` easing over the time it takes to settle. */
export const springTiming = (response: number, damping: number): Timing => {
  const frequency = (2 * Math.PI) / response
  const decay = damping * frequency
  const swing = frequency * Math.sqrt(1 - damping * damping)
  const settled = Math.log(500) / decay
  const steps = 40
  const points = Array.from({ length: steps + 1 }, (_, step) => {
    if (step === steps) return "1"
    const time = (settled * step) / steps
    return (1 - Math.exp(-decay * time) * (Math.cos(swing * time) + (decay / swing) * Math.sin(swing * time))).toFixed(3)
  })
  return { easing: `linear(${points.join(",")})`, duration: Math.round(settled * 1000) }
}

const plainTiming: Timing = { easing: "cubic-bezier(0.3, 1.4, 0.6, 1)", duration: 260 }
const canSpring = () => typeof CSS !== "undefined" && CSS.supports?.("animation-timing-function", "linear(0, 1)") === true

let springs: { readonly pill: Timing; readonly face: Timing } | undefined
const timings = () =>
  (springs ??= canSpring() ? { pill: springTiming(0.28, 0.62), face: springTiming(0.3, 0.6) } : { pill: plainTiming, face: plainTiming })

// ---------------------------------------------------------------------------
// Playing

export const REACTION_EMOJI = "data-reaction-emoji"
export const REACTION_COUNT = "data-reaction-count"
export const REACTION_FACE = "data-reaction-face"
/** Where a message's specks fly, over its chips. */
export const REACTION_SPARKS = "data-reaction-sparks"

export type ArrivalContext = {
  readonly viewerId: string | undefined
  /** The viewer's own message. */
  readonly out: boolean
  /** On a bubble in the accent color, where an emoji's own colors are hard to see. */
  readonly onAccent: boolean
}

const pop = (element: Element, from: number, timing: Timing, delay: number, transformOrigin = "50% 50%") =>
  element.animate(
    [
      { transform: `scale(${from})`, transformOrigin },
      { transform: "scale(1)", transformOrigin },
    ],
    { ...timing, delay, fill: "backwards" },
  )

/** Somebody's face springs in. */
export const popFace = (face: Element, delay: number): void => {
  pop(face, 0.01, timings().face, delay)
}

const played = new WeakSet<ReactionArrival>()

/** Play an arrival on its chip, once however often the chip is handed over. */
export const playArrival = (chip: HTMLElement, arrival: ReactionArrival, context: ArrivalContext): void => {
  if (played.has(arrival)) return
  played.add(arrival)
  const emoji = chip.querySelector<HTMLElement>(`[${REACTION_EMOJI}]`)
  if (!emoji || typeof chip.animate !== "function") return
  const count = chip.querySelector(`[${REACTION_COUNT}]`)
  const isNew = arrival.kind === "new"
  const faces = [...chip.querySelectorAll(`[${REACTION_FACE}]`)].filter(
    (face) => isNew || arrival.userIds.has(face.getAttribute(REACTION_FACE) as UserID),
  )
  const changed = count ? [count] : faces

  if (matchMedia("(prefers-reduced-motion: reduce)").matches) {
    for (const element of isNew ? [chip] : changed) element.animate({ opacity: [0, 1] }, { duration: 160 })
    return
  }

  // Measured before anything is scaled.
  const mine = context.viewerId !== undefined && arrival.userIds.has(context.viewerId as UserID)
  if (mine || (context.out && sparkIsDue())) spark(chip, emoji, mine ? sparks.own : sparks.others, arrival.emoji, context.onAccent)

  const { pill, face } = timings()
  if (isNew) {
    pop(chip, 0.01, pill, 50, `${emoji.offsetLeft + emoji.offsetWidth / 2}px 50%`)
    pop(emoji, 0.2, face, 80)
    for (const element of changed) pop(element, 0.01, face, 140)
    return
  }
  emoji.animate(
    [1, 0.82, 1.28, 0.96, 1].map((scale, index) => ({ transform: `scale(${scale})`, offset: [0, 0.18, 0.48, 0.76, 1][index]! })),
    { duration: 380, easing: "ease-in-out" },
  )
  for (const element of changed) pop(element, 0.01, face, 60)
}

/**
 * The chip of a reaction the viewer takes back fades where it stood (Mac
 * `MessageReactionsView.animateRemove`), while others stay beside it.
 */
export const playRemoval = (chip: HTMLElement): void => leaveCopy(chip, 0.96)

/** Something leaves a message by fading and shrinking to `scale` where it stood. A copy does: the thing itself is gone at once. */
export const leaveCopy = (chip: HTMLElement, scale: number, transformOrigin = "50% 50%"): void => {
  const row = chip.closest<HTMLElement>("[data-message-row]")
  if (!row || typeof chip.animate !== "function") return
  const { left, top, width, height } = chip.getBoundingClientRect()
  const origin = row.getBoundingClientRect()
  const copy = chip.cloneNode(true) as HTMLElement
  copy.removeAttribute("title")
  copy.setAttribute("aria-hidden", "true")
  copy.inert = true
  Object.assign(copy.style, {
    position: "absolute",
    left: `${left - origin.left}px`,
    top: `${top - origin.top}px`,
    width: `${width}px`,
    height: `${height}px`,
    margin: "0",
    zIndex: "1",
    pointerEvents: "none",
    transformOrigin,
  })
  row.append(copy)
  const still = matchMedia("(prefers-reduced-motion: reduce)").matches
  const fade = copy.animate({ opacity: [1, 0], ...(still ? {} : { transform: ["scale(1)", `scale(${scale})`] }) }, { duration: 140, easing: "ease-in", fill: "forwards" })
  fade.onfinish = fade.oncancel = () => copy.remove()
}

const sparks = {
  own: { count: 9, distance: 24, speck: 3.4 },
  others: { count: 7, distance: 21, speck: 2.8 },
} as const

/** Reactions from others that come in together do not all go off. */
const OTHERS_INTERVAL_MS = 500
let lastOthers = Number.NEGATIVE_INFINITY
const sparkIsDue = (): boolean => {
  const now = performance.now()
  if (now - lastOthers <= OTHERS_INTERVAL_MS) return false
  lastOthers = now
  return true
}

/** Specks from the middle of the emoji, in a fan that leaves out the side of the faces. */
const spark = (chip: HTMLElement, from: HTMLElement, size: (typeof sparks)[keyof typeof sparks], emoji: string, onAccent: boolean) => {
  const host = chip.closest(`[data-message-row]`)?.querySelector<HTMLElement>(`[${REACTION_SPARKS}]`)
  if (!host) return
  const origin = host.getBoundingClientRect()
  const start = from.getBoundingClientRect()
  const side = getComputedStyle(host).direction === "rtl" ? -1 : 1
  const palette = emojiPalette(emoji)
  const colors = (onAccent ? palette.map(lightened) : palette).map(cssColor)
  for (let index = 0; index < size.count; index += 1) {
    const angle = ((60 + (240 * index) / (size.count - 1)) * Math.PI) / 180
    const large = index % 2 === 0
    const width = large ? size.speck : size.speck * 0.72
    const reach = large ? size.distance * 0.86 : size.distance
    const speck = document.createElement("span")
    Object.assign(speck.style, {
      position: "absolute",
      left: `${start.left + start.width / 2 - origin.left - width / 2}px`,
      top: `${start.top + start.height / 2 - origin.top - width / 2}px`,
      width: `${width}px`,
      height: `${width}px`,
      borderRadius: "50%",
      backgroundColor: colors[index % colors.length]!,
      opacity: "0",
    })
    host.append(speck)
    const at = (distance: number, scale: number, opacity: number, offset: number) => ({
      transform: `translate(${side * Math.cos(angle) * distance}px, ${Math.sin(angle) * distance}px) scale(${scale})`,
      opacity,
      offset,
    })
    const flight = speck.animate([at(7, 0, 0, 0), at(reach * 0.68, 1, 1, 0.3), at(reach * 0.93, 0.8, 1, 0.65), at(reach, 0, 0.5, 1)], {
      duration: 520,
      delay: 110,
      easing: "cubic-bezier(0.3, 0.55, 0.6, 1)",
    })
    flight.onfinish = flight.oncancel = () => speck.remove()
  }
}
