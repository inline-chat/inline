/**
 * Whether the list moves because the reader moves it: a wheel, a finger, a
 * scroll key, the scrollbar, or a jump they asked for. The list also moves by
 * itself (following a streaming reply, keeping a place while rows above
 * change), and those scrolls must not count.
 *
 * `active` turns on with the first such scroll and off `REST_MS` after the
 * list rests (Mac `TimelineFloatingHeader.idleDelay`).
 */

import type { Clock, HostEvent } from "@inline/timeline"

/** How long after the list rests it still counts as moving. Mac `idleDelay`. */
export const REST_MS = 2000

/** A scroll this soon after an input is that input's. Later ones follow on until `scrollEnd` (momentum, a smooth page). */
export const INPUT_SCROLL_MS = 500

export interface ReaderMotion {
  active(): boolean
  readonly listen: (event: HostEvent) => void
  dispose(): void
}

export const createReaderMotion = (options: {
  clock: Clock
  /** A jump the reader asked for is running. */
  jumping: () => boolean
  /** `active` changed. */
  onChange: () => void
}): ReaderMotion => {
  const { clock } = options
  let active = false
  /** The scroll under way is the reader's. */
  let moving = false
  /** A scroll is under way, whoever caused it. */
  let scrolling = false
  /** A finger or the scrollbar is held. */
  let held = false
  let inputAt = Number.NEGATIVE_INFINITY
  let cancelRest: (() => void) | undefined

  const rest = () => {
    if (!moving) return
    moving = false
    cancelRest?.()
    cancelRest = clock.setTimeout(() => {
      cancelRest = undefined
      active = false
      options.onChange()
    }, REST_MS)
  }

  return {
    active: () => active,
    listen: (event) => {
      switch (event.kind) {
        case "input":
          // A finger that only rests on the list has no direction yet.
          if (event.direction === undefined && event.source !== "scrollbar") return
          inputAt = clock.now()
          held = event.held ?? false
          return
        case "scroll":
          scrolling = true
          if (!moving && !held && clock.now() - inputAt > INPUT_SCROLL_MS && !options.jumping()) return
          moving = true
          cancelRest?.()
          cancelRest = undefined
          if (active) return
          active = true
          options.onChange()
          return
        case "scrollEnd":
          scrolling = false
          if (!held) rest()
          return
        case "inputEnd":
          held = false
          // Let go while the list still moves: its momentum ends with `scrollEnd`.
          if (!scrolling) rest()
          return
      }
    },
    dispose: () => {
      cancelRest?.()
      cancelRest = undefined
    },
  }
}
