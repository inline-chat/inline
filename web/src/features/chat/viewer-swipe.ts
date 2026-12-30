/**
 * What a finger does to the media viewer while its photo is not zoomed in, as
 * in the iPhone app's gallery: sideways brings the media beside it, down puts
 * the viewer away.
 *
 * The finger's first 10 px say which of the two it is. Past a quarter of the
 * width, or with a flick, the next one comes; past 120 px down, or with a
 * flick, the viewer closes; anything less goes back. A second finger is a
 * pinch, which `ViewerZoom` takes.
 *
 * Framework-free: the view draws `view` as a transform of the media, and the
 * one beside it a width further.
 */

import { batch, signal, type Dispose, type ReadSignal } from "@inline/reactive"

export type SwipeView = {
  /** How far the media is from its place, in CSS pixels. */
  readonly x: number
  readonly y: number
  /** On its way to a place on its own; otherwise it follows the finger. */
  readonly glides: boolean
  /** The one coming into view with it: 1 the next, -1 the one before. */
  readonly beside?: 1 | -1
}

export type SwipeOptions = {
  /** The photo is zoomed in: a finger moves it (`ViewerZoom`). */
  readonly zoomed: () => boolean
  /** A long press opened the menu: the finger is still down, and moves nothing under it. */
  readonly menuOpen: () => boolean
  /** Whether there is one after (1) or before (-1). */
  readonly has: (by: 1 | -1) => boolean
  readonly step: (by: 1 | -1) => void
  readonly close: () => void
}

const REST: SwipeView = { x: 0, y: 0, glides: false }
/** From here on it is a swipe, and says which way. */
const AXIS_PX = 10
const CLOSE_PX = 120
/** A finger this fast as it lets go has thrown it, in px per ms. */
const FLICK = 0.5
/** The speed is of the last moments: a finger that stopped throws nothing. */
const FLICK_MS = 100
/** `motion.durationNormal`, which moves the media the rest of the way. */
const GLIDE_MS = 160
/** The browser's own controls of a video are at its lower edge. */
const VIDEO_CONTROLS_PX = 72
/** Between two photos on their way. */
export const SWIPE_GAP = 16

type Sample = { readonly x: number; readonly y: number; readonly at: number }

export class ViewerSwipe {
  readonly #view = signal<SwipeView>(REST)
  readonly view: ReadSignal<SwipeView> = this.#view
  readonly #options: SwipeOptions
  #gliding: { readonly timer: ReturnType<typeof setTimeout>; readonly by?: 1 | -1 } | undefined
  #rtl = false

  constructor(options: SwipeOptions) {
    this.#options = options
  }

  /** For the stage: the media and what is around it. */
  readonly part = {
    attach: (stage: HTMLElement): Dispose => {
      const listening = new AbortController()
      this.#follow(stage, { signal: listening.signal })
      return () => {
        listening.abort()
        clearTimeout(this.#gliding?.timer)
        this.#gliding = undefined
        this.#view.set(REST)
      }
    },
  }

  /** In right to left the next one is on the left. */
  #toward(x: number): 1 | -1 {
    return x < 0 !== this.#rtl ? 1 : -1
  }

  #follow(stage: HTMLElement, until: AddEventListenerOptions): void {
    let from: Sample | undefined
    let finger = -1
    let axis: "x" | "y" | undefined
    let samples: Sample[] = []
    /** A finger that moved something has pressed nothing. */
    let swiped = false
    const end = () => {
      from = undefined
      axis = undefined
      samples = []
    }
    stage.addEventListener(
      "pointerdown",
      (event) => {
        if (event.pointerType !== "touch") return void (swiped = false)
        if (from) {
          // A second finger.
          if (axis) this.#glide(0)
          return end()
        }
        if (!event.isPrimary) return
        swiped = false
        this.#settle()
        const { target } = event
        if (this.#options.zoomed()) return
        if (target instanceof Element && target.localName === "video" && target.getBoundingClientRect().bottom - event.clientY < VIDEO_CONTROLS_PX) return
        this.#rtl = stage.ownerDocument.defaultView?.getComputedStyle(stage).direction === "rtl"
        finger = event.pointerId
        from = { x: event.clientX, y: event.clientY, at: event.timeStamp }
        samples = [from]
      },
      until,
    )
    stage.addEventListener(
      "pointermove",
      (event) => {
        if (!from || event.pointerId !== finger) return
        const x = event.clientX - from.x
        const y = event.clientY - from.y
        if (!axis) {
          if (Math.hypot(x, y) < AXIS_PX) return
          if (this.#options.menuOpen()) return end()
          axis = Math.abs(x) > Math.abs(y) ? "x" : "y"
          swiped = true
        }
        samples.push({ x: event.clientX, y: event.clientY, at: event.timeStamp })
        // Where there is nothing to go to, it gives a little.
        if (axis === "x") {
          const by = this.#toward(x)
          this.#view.set(this.#options.has(by) ? { x, y: 0, glides: false, beside: by } : { x: x / 3, y: 0, glides: false })
        }
        else this.#view.set({ x: 0, y: y > 0 ? y : y / 3, glides: false })
      },
      until,
    )
    stage.addEventListener(
      "pointerup",
      (event) => {
        if (!from || event.pointerId !== finger) return
        const x = event.clientX - from.x
        const y = event.clientY - from.y
        const recent = samples.find((sample) => event.timeStamp - sample.at <= FLICK_MS) ?? { x: event.clientX, y: event.clientY, at: event.timeStamp }
        const ms = Math.max(1, event.timeStamp - recent.at)
        const speed = { x: (event.clientX - recent.x) / ms, y: (event.clientY - recent.y) / ms }
        const by = this.#toward(x)
        const along = axis
        end()
        if (along === "y" && y > 0 && (y > CLOSE_PX || speed.y > FLICK) && speed.y > -FLICK) this.#options.close()
        else if (along === "x" && this.#options.has(by) && (Math.abs(x) > stage.clientWidth / 4 || speed.x * Math.sign(x) > FLICK) && speed.x * Math.sign(x) > -FLICK) {
          this.#glide(Math.sign(x) * (stage.clientWidth + SWIPE_GAP), by)
        } else if (along) this.#glide(0)
      },
      until,
    )
    stage.addEventListener(
      "pointercancel",
      (event) => {
        if (!from || event.pointerId !== finger) return
        if (axis) this.#glide(0)
        end()
      },
      until,
    )
    // Not a click on the photo, which would zoom it, nor one beside it, which would close the viewer.
    stage.addEventListener(
      "click",
      (event) => {
        if (!swiped) return
        swiped = false
        event.preventDefault()
        event.stopImmediatePropagation()
      },
      { ...until, capture: true },
    )
  }

  /** The rest of the way, to `x`; `by`: the one beside it takes its place there. */
  #glide(x: number, by?: 1 | -1): void {
    const { beside } = this.#view.peek()
    this.#view.set({ x, y: 0, glides: true, ...(beside ? { beside } : {}) })
    this.#gliding = { timer: setTimeout(() => this.#settle(), GLIDE_MS), ...(by ? { by } : {}) }
  }

  /** It is there. Also at once, for a finger that comes down before that. */
  #settle(): void {
    const gliding = this.#gliding
    if (!gliding) return
    clearTimeout(gliding.timer)
    this.#gliding = undefined
    batch(() => {
      if (gliding.by) this.#options.step(gliding.by)
      this.#view.set(REST)
    })
  }
}
