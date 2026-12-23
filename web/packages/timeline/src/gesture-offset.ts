/**
 * The scroll offset where a gesture owns it: Safari on iPhone and iPad.
 *
 * While a finger drags the list or a fling carries it on, the system moves it
 * from where the gesture had it. A position the page sets meanwhile holds for
 * one frame, then the list is back on the gesture's path, so a correction for
 * older rows throws the reader up by all of them (iOS 27.3; the browser's own
 * `overflow-anchor` does the same). Corrections made during a gesture are
 * therefore held as a margin that lifts the content by as much, which moves
 * nothing on screen, and become the scroll position once the list rests. Going
 * somewhere else (a jump) stops the gesture first.
 *
 * What the margin lifts out cannot be scrolled to, so a gesture ends at the
 * first row there was when it began, and flings in quick succession are one
 * gesture. `GESTURE_REACH_PX` keeps that row far away; a fling that does get
 * there ends at once instead of bouncing, and the next one goes on.
 *
 * To check in the simulator: fling up through a long chat in Safari. The
 * messages on screen move evenly while older ones come in, and "Jump to
 * latest" works while the list still moves. With the page kept busy for half
 * a second during a fling, the messages still go on from where they were.
 */

import { GESTURE_REST_MS } from "./constants"
import type { Clock, OffsetWrite } from "./host"

export type ScrollOffset = {
  /** Where the reader is, with what is held. */
  read(): number
  write(offset: number, kind?: OffsetWrite): void
  /** What the margin takes from the content's height. */
  held(): number
  touchStart(): void
  /** The last finger went up. */
  touchEnd(): void
  scrolled(): void
  /** The browser's `scrollend`. */
  rested(): void
  /** End a gesture's movement where it is. */
  stop(): void
  dispose(): void
}

const nothing = () => {}

export const plainOffset = (container: HTMLElement): ScrollOffset => ({
  read: () => container.scrollTop,
  write: (offset) => {
    container.scrollTop = offset
  },
  held: () => 0,
  touchStart: nothing,
  touchEnd: nothing,
  scrolled: nothing,
  rested: nothing,
  stop: nothing,
  dispose: nothing,
})

/** Only Safari on iPhone and iPad knows this property; no feature tells what a fling does. (A test's DOM says yes to anything.) */
export const gesturesOwnOffset = (view: Window | null): boolean => {
  const css = (view as (Window & typeof globalThis) | null)?.CSS
  const knows = (value: string) => css?.supports?.("-webkit-touch-callout", value) === true
  return knows("none") && !knows("no-such-value")
}

export const gestureOffset = (container: HTMLElement, content: HTMLElement, clock: Clock): ScrollOffset => {
  let held = 0
  let finger = false
  let moving = false
  /** Where the last write put it, to know its scroll event from a movement. */
  let written: number | undefined
  let cancelRest: (() => void) | undefined

  const hold = (px: number) => {
    held = px
    content.style.marginBlockStart = px === 0 ? "" : `${-px}px`
  }
  const read = () => container.scrollTop + held

  const put = (offset: number) => {
    container.scrollTop = offset
    written = container.scrollTop
  }

  const settle = (offset = read()) => {
    cancelRest?.()
    cancelRest = undefined
    moving = false
    if (held === 0) return
    hold(0)
    put(offset)
  }

  const waitForRest = () => {
    cancelRest?.()
    // In two parts: after a busy moment a timer comes before the positions the list went through meanwhile.
    cancelRest = clock.setTimeout(() => {
      cancelRest = clock.setTimeout(() => {
        cancelRest = undefined
        if (!finger) settle()
      }, GESTURE_REST_MS / 2)
    }, GESTURE_REST_MS / 2)
  }

  const stop = () => {
    if (!finger && !moving) return
    const offset = read()
    // An element that cannot scroll has no gesture to follow.
    container.style.overflowY = "hidden"
    void container.offsetHeight
    settle(offset)
    container.style.overflowY = ""
  }

  return {
    read,
    write: (offset, kind) => {
      if (finger || moving) {
        if (kind === "correction") {
          hold(offset - container.scrollTop)
          return
        }
        stop()
      }
      put(offset)
    },
    held: () => held,
    touchStart: () => {
      finger = true
    },
    touchEnd: () => {
      finger = false
      // It may have thrown the list, which the page hears of later.
      moving = true
      waitForRest()
    },
    scrolled: () => {
      // A trackpad sends no touches, so any movement counts that is not from here.
      if (!finger && !moving && container.scrollTop === written) return
      moving = true
      if (finger) return
      if (held > 0 && container.scrollTop <= 0) stop()
      else waitForRest()
    },
    rested: () => {
      moving = false
      if (!finger) settle()
    },
    stop,
    dispose: () => {
      cancelRest?.()
      hold(0)
    },
  }
}
