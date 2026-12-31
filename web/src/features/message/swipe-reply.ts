/**
 * A finger that moves a message sideways replies to it, as in the iPhone app
 * (`MessageCell.swift`): the message follows the finger, an arrow comes up
 * where it was, and letting go past 60 px runs the message's own Reply.
 *
 * The first 10 px say what the finger is doing. The rows leave moves up and
 * down to the browser (`touch-action`), so this never holds up a scroll. A
 * swipe that starts at the window's edge is the browser's (back), one on what
 * scrolls or slides sideways itself is that thing's.
 *
 * Framework-free: moves the row it is on, and says where the arrow is (`view`).
 */

import type { MessageRowId } from "@inline/core-protocol"
import { signal, type Dispose, type ReadSignal } from "@inline/reactive"
import { PIN_ATTRIBUTE } from "../timeline/sticky-attributes"

export type SwipeReplyView = {
  /** The side the message leaves free. */
  readonly side: "left" | "right"
  /** The middle of the message, from the top of the list. */
  readonly y: number
  /** From 0 to 1, where the message goes no further. */
  readonly progress: number
  /** Letting go now replies. */
  readonly ready: boolean
}

export type SwipeReplyOptions = {
  /** The way the message goes: 1 to the right, -1 to the left. */
  readonly direction: () => 1 | -1
  /** Reply to it, or undefined where that cannot be. */
  readonly reply: (rowId: MessageRowId) => (() => void) | undefined
}

const AXIS_PX = 10
/** Steeper than this (24 degrees) is no swipe. */
const MAX_SLOPE = 0.445
const REPLY_PX = 60
const MAX_PX = 80
/** Safari's back and forward swipes start here. */
const EDGE_PX = 24
const GLIDE_MS = 200

const TAKES_SIDEWAYS = '[role="slider"], input, textarea, video, audio'

/** Whether a sideways move from here is something else's: a waveform, a wide table or code. */
const isTaken = (target: Element, row: Element): boolean => {
  if (target.closest(TAKES_SIDEWAYS)) return true
  for (let element: Element | null = target; element && element !== row; element = element.parentElement) {
    if (element.scrollWidth > element.clientWidth && /auto|scroll/.test(getComputedStyle(element).overflowX)) return true
  }
  return false
}

export class SwipeReply {
  readonly #view = signal<SwipeReplyView | undefined>(undefined)
  /** The arrow, while a message is on its way. */
  readonly view: ReadSignal<SwipeReplyView | undefined> = this.#view
  readonly #options: SwipeReplyOptions
  /** Ends the swipe under way. */
  #stop: ((glide: boolean) => void) | undefined

  constructor(options: SwipeReplyOptions) {
    this.#options = options
  }

  /** For the list the rows are in. */
  attach(list: HTMLElement): Dispose {
    const listening = new AbortController()
    const until = { signal: listening.signal }
    /** A finger that moved something has pressed nothing. */
    let swiped = false
    list.addEventListener(
      "pointerdown",
      (event) => {
        swiped = false
        // A second finger, too.
        this.#stop?.(true)
        if (event.pointerType === "touch" && event.isPrimary) this.#follow(list, event, () => (swiped = true))
      },
      until,
    )
    list.addEventListener(
      "click",
      (event) => {
        if (!swiped) return
        swiped = false
        event.preventDefault()
        event.stopImmediatePropagation()
      },
      { ...until, capture: true },
    )
    return () => {
      listening.abort()
      this.#stop?.(false)
    }
  }

  #follow(list: HTMLElement, down: PointerEvent, onSwipe: () => void): void {
    const target = down.target
    if (!(target instanceof Element)) return
    const row = target.closest<HTMLElement>("[data-message-row]")
    const rowId = row?.getAttribute("data-message-row")
    if (!row || !rowId || down.clientX < EDGE_PX || down.clientX > innerWidth - EDGE_PX) return

    const following = new AbortController()
    const until = { signal: following.signal }
    const direction = this.#options.direction()
    let reply: (() => void) | undefined
    /** What moves: nothing until it is a swipe. */
    let moved: readonly HTMLElement[] = []
    let y = 0
    let x = 0
    const stop = (glide: boolean) => {
      following.abort()
      this.#stop = undefined
      this.#view.set(undefined)
      for (const element of moved) {
        element.style.translate = ""
        if (glide && x > 0 && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
          element.animate({ translate: [`${direction * x}px`, "0"] }, { duration: GLIDE_MS, easing: "ease-out" })
        }
      }
    }
    this.#stop = stop
    const doc = list.ownerDocument
    doc.addEventListener(
      "pointermove",
      (event) => {
        if (event.pointerId !== down.pointerId) return
        const along = (event.clientX - down.clientX) * direction
        const across = Math.abs(event.clientY - down.clientY)
        if (moved.length === 0) {
          if (Math.hypot(along, across) < AXIS_PX) return
          reply = along > 0 && across <= along * MAX_SLOPE && !isTaken(target, row) ? this.#options.reply(rowId) : undefined
          if (!reply) return stop(false)
          onSwipe()
          const box = row.getBoundingClientRect()
          const area = list.getBoundingClientRect()
          y = (Math.max(box.top, area.top) + Math.min(box.bottom, area.bottom)) / 2 - area.top
          moved = [row, ...pinsBeside(list, row, box)]
        }
        x = Math.min(MAX_PX, Math.max(0, along - AXIS_PX))
        for (const element of moved) element.style.translate = `${direction * x}px`
        this.#view.set({ side: direction < 0 ? "right" : "left", y, progress: x / MAX_PX, ready: x >= REPLY_PX })
      },
      until,
    )
    doc.addEventListener(
      "pointerup",
      (event) => {
        if (event.pointerId !== down.pointerId) return
        const replies = x >= REPLY_PX
        stop(true)
        if (replies) reply?.()
      },
      until,
    )
    // The browser took the finger after all.
    doc.addEventListener("pointercancel", (event) => event.pointerId === down.pointerId && stop(true), until)
  }
}

/** The sender's avatar belongs to one message of a group (the last, or the first in the minimal style), and stands beside another while that one is out of sight (`timeline/sticky.tsx`). */
const pinsBeside = (list: HTMLElement, row: HTMLElement, box: DOMRect): HTMLElement[] =>
  Array.from(list.querySelectorAll<HTMLElement>(`[${PIN_ATTRIBUTE}]`)).filter((pin) => {
    if (row.contains(pin)) return false
    const { top, bottom } = pin.getBoundingClientRect()
    const middle = (top + bottom) / 2
    return middle > box.top && middle < box.bottom
  })
