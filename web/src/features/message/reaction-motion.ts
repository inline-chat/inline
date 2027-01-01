/**
 * How a reaction arrives, as on the Mac (`ReactionChipButton.playArrival`,
 * `ReactionSpark.swift`): the first of its emoji springs open around the
 * emoji and its face follows; one that others already gave bumps the emoji
 * and pops only the new face. The viewer's own reaction throws off a few
 * specks of the emoji's colors, someone else's on the viewer's message fewer.
 * Every other change of the chips moves in `playChange`.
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

/** What came with a change, by emoji. */
export type ReactionsArrivals = ReadonlyMap<string, ReactionArrival>

export type ShownReactions = {
  /** In display order. */
  readonly list: readonly ReactionSummary[]
  readonly arrivals: ReactionsArrivals
}

const noArrivals: ReactionsArrivals = new Map()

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

/** A spring (Mac `SpringPop.Spring`), damped by at most 1, as a `linear()` easing over the time it takes to settle. */
export const springTiming = (response: number, damping: number): Timing => {
  const frequency = (2 * Math.PI) / response
  const decay = damping * frequency
  const swing = frequency * Math.sqrt(1 - damping * damping)
  const settled = Math.log(500) / decay
  const steps = 40
  const points = Array.from({ length: steps + 1 }, (_, step) => {
    if (step === steps) return "1"
    const time = (settled * step) / steps
    const lag = swing > 0 ? Math.sin(swing * time) / swing : time
    return (1 - Math.exp(-decay * time) * (Math.cos(swing * time) + decay * lag)).toFixed(3)
  })
  return { easing: `linear(${points.join(",")})`, duration: Math.round(settled * 1000) }
}

const plainTiming: Timing = { easing: "cubic-bezier(0.3, 1.4, 0.6, 1)", duration: 260 }
const canSpring = () => typeof CSS !== "undefined" && CSS.supports?.("animation-timing-function", "linear(0, 1)") === true

/** `settle` is how rows move in the apps, without a bounce. */
let springs: { readonly pill: Timing; readonly face: Timing; readonly settle: Timing } | undefined
const timings = () =>
  (springs ??= canSpring()
    ? { pill: springTiming(0.28, 0.62), face: springTiming(0.3, 0.6), settle: springTiming(0.2667, 1) }
    : { pill: plainTiming, face: plainTiming, settle: { easing: "ease-out", duration: 260 } })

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

const played = new WeakSet<ReactionArrival>()
/** Where the emoji of a chip that moves comes to rest: sparks go off there, not where the chip still is. */
const resting = new WeakMap<ReactionArrival, Spot>()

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
  const isStill = matchMedia("(prefers-reduced-motion: reduce)").matches
  // A number people join rolls by itself (`playChange`), unless nothing may move.
  const changed = !count ? faces : isNew || isStill ? [count] : []

  if (isStill) {
    for (const element of isNew ? [chip] : changed) element.animate({ opacity: [0, 1] }, { duration: 160 })
    return
  }

  // Measured before anything is scaled.
  const mine = context.viewerId !== undefined && arrival.userIds.has(context.viewerId as UserID)
  if (mine || (context.out && sparkIsDue())) {
    const host = sparksOf(chip)
    if (host) spark(host, resting.get(arrival) ?? middleOf(emoji, host), mine ? sparks.own : sparks.others, arrival.emoji, context.onAccent)
  }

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

// ---------------------------------------------------------------------------
// Changing

/** Where something is in its line or chip, from the side it starts at, with what an animation does to it. */
type Place = {
  readonly element: HTMLElement
  readonly x: number
  readonly y: number
  readonly scale: number
  readonly opacity: string
}
type ChipLook = Place & {
  readonly width: number
  readonly height: number
  readonly fill: string
  readonly ink: string
  readonly faces: ReadonlyMap<string, Place>
  readonly count: (Place & { readonly text: string }) | undefined
}
/** How a message's chips, and the time after them, look at one moment. */
export type ReactionsLook = {
  readonly width: number
  readonly chips: ReadonlyMap<string, ChipLook>
  readonly after: readonly Place[]
}

/** What a change moves; the next one takes over from where it is. */
const MOVE = "reaction-move"
const FADE = { duration: 200, easing: "ease-in-out" } as const
/** How far an old and a new number travel when it rolls. */
const ROLL = 10
/** A leaving chip or face shrinks to this, and a face that takes a number's place grows from it. */
const AWAY = 0.01

/** Where a face of `chip` stands so that it does not reach past the end of `pill`. */
const insideOf = (pill: ChipLook, face: Place, chip: ChipLook) => Math.min(face.x, pill.width - chip.height + face.y)

const isRTL = (element: Element) => getComputedStyle(element).direction === "rtl"

const placeIn = (host: Element, element: HTMLElement): Place => {
  const frame = host.getBoundingClientRect()
  const box = element.getBoundingClientRect()
  // Arrivals scale about the middle. Whole pixels in `offsetWidth` are not a scale.
  const drawn = element.offsetWidth > 0 ? box.width / element.offsetWidth : 1
  const scale = Math.abs(drawn - 1) < 0.03 ? 1 : drawn
  const start = isRTL(host) ? frame.right - box.right : box.left - frame.left
  return {
    element,
    x: start + (box.width - box.width / scale) / 2,
    y: box.top - frame.top + (box.height - box.height / scale) / 2,
    scale,
    opacity: getComputedStyle(element).opacity,
  }
}

const lookAt = (line: HTMLElement): ReactionsLook => {
  const chips = new Map<string, ChipLook>()
  for (const emoji of line.querySelectorAll(`[${REACTION_EMOJI}]`)) {
    const chip = emoji.parentElement!
    const style = getComputedStyle(chip)
    const count = chip.querySelector<HTMLElement>(`[${REACTION_COUNT}]`)
    chips.set(emoji.textContent, {
      ...placeIn(line, chip),
      width: Number.parseFloat(style.width) || chip.offsetWidth,
      height: chip.offsetHeight,
      fill: style.backgroundColor,
      ink: style.color,
      faces: new Map([...chip.querySelectorAll<HTMLElement>(`[${REACTION_FACE}]`)].map((face) => [face.getAttribute(REACTION_FACE)!, placeIn(chip, face)])),
      count: count ? { ...placeIn(chip, count), text: count.textContent } : undefined,
    })
  }
  const after = [...line.children].filter(
    (child): child is HTMLElement => child instanceof HTMLElement && !child.matches(`[role=group], [${REACTION_SPARKS}], [inert]`),
  )
  return { width: line.getBoundingClientRect().width, chips, after: after.map((element) => placeIn(line, element)) }
}

/** The chips in `line` before they change, for `playChange`. */
export const lookAtReactions = (line: HTMLElement | undefined): ReactionsLook | undefined =>
  line?.isConnected && typeof line.animate === "function" && typeof line.getAnimations === "function" ? lookAt(line) : undefined

/**
 * Move the chips in `line` from how they looked `before` (Mac `ReactionChipButton.move`): a chip's width, faces and
 * fill change together, its number rolls, and what leaves shrinks inside the closing chip. The bubble, the time and the
 * chips beside it follow. New faces and chips play their arrivals besides.
 */
export const playChange = (line: HTMLElement, before: ReactionsLook, arrivals: ReactionsArrivals): void => {
  const still = matchMedia("(prefers-reduced-motion: reduce)").matches
  // Measured as the change ends, without what is left of the one before.
  for (const animation of line.getAnimations({ subtree: true })) if (animation.id === MOVE) animation.cancel()
  const now = lookAt(line)
  for (const [emoji, chip] of now.chips) {
    const arrival = arrivals.get(emoji)
    const mark = chip.element.querySelector(`[${REACTION_EMOJI}]`)
    const host = arrival && sparksOf(line)
    if (host && mark) resting.set(arrival, middleOf(mark, host))
  }
  for (const [emoji, chip] of before.chips) if (!now.chips.has(emoji)) leaveLine(line, chip, still)
  if (still) return

  const { settle } = timings()
  const move = (element: HTMLElement, keyframes: PropertyIndexedKeyframes, timing: KeyframeAnimationOptions = settle) =>
    element.animate(keyframes, { ...timing, id: MOVE })
  const slide = (element: HTMLElement, host: Element, x: number, y = 0) => {
    if (Math.abs(x) > 0.5 || Math.abs(y) > 0.5) move(element, { translate: [`${isRTL(host) ? -x : x}px ${y}px`, "0px 0px"] })
  }

  const kept = [...now.chips].flatMap(([emoji, chip]) => {
    const old = before.chips.get(emoji)
    return old ? [{ emoji, old, chip }] : []
  })
  const inLine = [
    ...kept.map(({ old, chip }) => ({ old, place: chip as Place })),
    ...now.after.flatMap((place) => before.after.filter((old) => old.element === place.element).map((old) => ({ old, place }))),
  ]
  // What follows a chip in its line is pushed by its width. When something changes lines, the chips take their final
  // room at once instead, so that it does not jump there halfway.
  const wraps = inLine.some(({ old, place }) => Math.abs(old.y - place.y) > 2)
  for (const { old, chip } of kept) {
    const grown = chip.width - old.width
    if (Math.abs(grown) < 0.5) continue
    move(chip.element, {
      width: [`${old.width}px`, `${chip.width}px`],
      ...(wraps ? { marginInlineEnd: [`${grown}px`, "0px"] } : {}),
    })
  }
  // A chip that comes or goes changes the room its line takes in the bubble, which goes there too.
  const room = before.width - line.getBoundingClientRect().width
  const last = (now.after.at(-1) ?? [...now.chips.values()].at(-1))?.element
  if (!wraps && room > 0.5) move(line, { minWidth: [`${before.width}px`, `${now.width}px`] })
  if (!wraps && room < -0.5 && last) move(last, { marginInlineEnd: [`${room}px`, "0px"] })
  const starts = inLine.map(({ old, place }) => ({ element: place.element, old, start: placeIn(line, place.element) }))
  for (const { element, old, start } of starts) slide(element, line, old.x - start.x, old.y - start.y)

  for (const { emoji, old, chip } of kept) {
    if (old.fill !== chip.fill) move(chip.element, { backgroundColor: [old.fill, chip.fill] }, FADE)

    const newcomers = arrivals.get(emoji)?.userIds
    for (const [userId, face] of chip.faces) {
      const from = old.faces.get(userId)
      if (from) {
        slide(face.element, chip.element, from.x - face.x)
        continue
      }
      face.element.animate({ opacity: [0, 1] }, settle)
      if (newcomers?.has(userId as UserID)) continue
      face.element.animate({ scale: [AWAY, 1] }, settle)
      slide(face.element, chip.element, insideOf(old, face, chip) - face.x)
    }
    for (const [userId, face] of old.faces) {
      if (chip.faces.has(userId)) continue
      face.element.removeAttribute(REACTION_FACE)
      const inside = insideOf(chip, face, chip) - face.x
      takeOut(chip.element, face, { scale: [face.scale, AWAY] }, FADE)
      face.element.animate({ translate: ["0px", `${isRTL(chip.element) ? -inside : inside}px`] }, { ...settle, fill: "forwards" })
    }

    // Where faces take the number's place, or it theirs, it only fades.
    const from = old.count
    const to = chip.count
    if (from?.text === to?.text) continue
    const roll = from && to ? (Number(to.text) > Number(from.text) ? ROLL : -ROLL) : 0
    if (to) {
      to.element.animate({ opacity: [0, 1] }, settle)
      if (roll) move(to.element, { translate: [`0px ${roll}px`, "0px 0px"] })
    }
    if (from) {
      const number = from.element.cloneNode() as HTMLElement
      number.removeAttribute(REACTION_COUNT)
      number.textContent = from.text
      number.style.color = old.ink
      takeOut(chip.element, { ...from, element: number }, { translate: ["0px 0px", `0px ${-roll}px`] }, roll ? settle : FADE)
    }
  }
}

/** A chip nobody gives any more shrinks where it stood, under the ones that take its place. */
const leaveLine = (line: HTMLElement, chip: ChipLook, still: boolean) => {
  const { element } = chip
  element.removeAttribute("title")
  element.querySelector(`[${REACTION_EMOJI}]`)?.removeAttribute(REACTION_EMOJI)
  element.style.width = `${chip.width}px`
  takeOut(line, chip, still ? {} : { scale: [chip.scale, AWAY] }, FADE)
}

/** Fade `part` out of `host` from where it was, out of the layout and out of reach. */
const takeOut = (host: HTMLElement, part: Place, keyframes: PropertyIndexedKeyframes, timing: KeyframeAnimationOptions) => {
  const { element } = part
  for (const animation of element.getAnimations?.({ subtree: true }) ?? []) animation.cancel()
  element.inert = true
  element.setAttribute("aria-hidden", "true")
  Object.assign(element.style, {
    position: "absolute",
    insetInlineStart: `${part.x}px`,
    top: `${part.y}px`,
    margin: "0",
    pointerEvents: "none",
  })
  host.prepend(element)
  const leaving = element.animate({ opacity: [part.opacity, "0"], ...keyframes }, { ...timing, fill: "forwards" })
  leaving.onfinish = leaving.oncancel = () => element.remove()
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

type Spot = { readonly x: number; readonly y: number }

/** What a row's sparks are drawn in. It moves with the bubble, so their place is kept from its corner. */
const sparksOf = (element: Element) => element.closest(`[data-message-row]`)?.querySelector<HTMLElement>(`[${REACTION_SPARKS}]`) ?? undefined

const middleOf = (element: Element, host: Element): Spot => {
  const box = element.getBoundingClientRect()
  const origin = host.getBoundingClientRect()
  return { x: box.left + box.width / 2 - origin.left, y: box.top + box.height / 2 - origin.top }
}

/** Specks from the middle of the emoji, in a fan that leaves out the side of the faces. */
const spark = (host: HTMLElement, from: Spot, size: (typeof sparks)[keyof typeof sparks], emoji: string, onAccent: boolean) => {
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
      left: `${from.x - width / 2}px`,
      top: `${from.y - width / 2}px`,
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
