/**
 * Zoom and pan of the photo in the media viewer.
 *
 * - A click zooms in where it lands, to the photo's own size or twice the
 *   fitted size, whichever is larger; another click fits it again.
 * - A pinch (trackpad, touch) and Ctrl with the wheel zoom around the pointer.
 * - Zoomed in, a drag, the wheel and the arrow keys move the photo, never
 *   past its edges. `+`, `-` and `0` zoom in, out and back.
 *
 * Framework-free: the view draws `view` as a transform of the photo's box,
 * which sits centered in its stage (its parent element) at the fitted size.
 */

import { signal, type Dispose, type ReadSignal } from "@inline/reactive"

type Point = { readonly x: number; readonly y: number }
type Size = { readonly width: number; readonly height: number }

export type ZoomView = {
  /** Of the fitted size; 1 is the whole photo. */
  readonly scale: number
  /** How far the photo's center is from the stage's, in CSS pixels. */
  readonly x: number
  readonly y: number
  /** One step (a click, a key), which glides; a drag or a pinch follows the hand. */
  readonly glides: boolean
}

const FIT: ZoomView = { scale: 1, x: 0, y: 0, glides: true }
/** Any photo can be zoomed this far; a large one up to twice its own size. */
const LEAST_MAX = 4
/** A press that moves less than this is a click. */
const DRAG_PX = 4
/** The second click of a double-click belongs to the first. */
const DOUBLE_CLICK_MS = 300
/** One notch of a mouse wheel is worth many events of a trackpad's pinch. */
const WHEEL_PX = 25
const LINE_PX = 16

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value))

/**
 * The view at `scale`, with the point of the photo under `at` (from the
 * stage's center) staying there. A side that fits its stage is centered; one
 * that does not covers it from edge to edge.
 */
export const zoomAt = (view: ZoomView, scale: number, at: Point, photo: Size, stage: Size, glides = false): ZoomView => {
  const by = scale / view.scale
  const place = (offset: number, point: number, side: number, room: number) => {
    const reach = (side * scale - room) / 2
    return reach > 0 ? clamp(point - (point - offset) * by, -reach, reach) : 0
  }
  return {
    scale,
    x: place(view.x, at.x, photo.width, stage.width),
    y: place(view.y, at.y, photo.height, stage.height),
    glides,
  }
}

const pointAt = (event: MouseEvent): Point => ({ x: event.clientX, y: event.clientY })

/** Safari's trackpad pinch (it sends no Ctrl wheel events for one). */
type GestureEvent = MouseEvent & { readonly scale: number }

export class ViewerZoom {
  readonly #view = signal<ZoomView>(FIT)
  readonly view: ReadSignal<ZoomView> = this.#view
  readonly #ownWidth: () => number
  #box: HTMLElement | undefined

  /** `ownWidth`: the photo's own width in pixels. */
  constructor(ownWidth: () => number) {
    this.#ownWidth = ownWidth
  }

  /** For the photo's box. */
  readonly part = {
    attach: (box: HTMLElement): Dispose => {
      this.#box = box
      const listening = new AbortController()
      const until = { signal: listening.signal }
      this.#followPointers(box, until)
      this.#followWheel(box.closest("dialog") ?? box, { ...until, passive: false })
      box.ownerDocument.defaultView?.addEventListener("resize", () => this.#move(0, 0, false), until)
      return () => {
        listening.abort()
        if (this.#box === box) this.#box = undefined
      }
    },
  }

  /** The whole photo again (another one is shown). */
  reset(): void {
    this.#view.set({ ...FIT, glides: false })
  }

  /** A key of the viewer; returns whether it was taken. */
  key(key: string): boolean {
    const stage = this.#box?.parentElement
    if (!stage) return false
    const view = this.#view.peek()
    if (key === "+" || key === "=") this.#zoom(view.scale * 1.5, undefined, true)
    else if (key === "-") this.#zoom(view.scale / 1.5, undefined, true)
    else if (key === "0") this.#zoom(1, undefined, true)
    else if (view.scale === 1) return false
    else if (key === "ArrowLeft") this.#move(stage.clientWidth / 5, 0, true)
    else if (key === "ArrowRight") this.#move(-stage.clientWidth / 5, 0, true)
    else if (key === "ArrowUp") this.#move(0, stage.clientHeight / 5, true)
    else if (key === "ArrowDown") this.#move(0, -stage.clientHeight / 5, true)
    else return false
    return true
  }

  /** `at`: a point of the window; default the stage's center. */
  #zoom(scale: number, at: Point | undefined, glides: boolean, moved: Point = { x: 0, y: 0 }): void {
    const box = this.#box
    const stage = box?.parentElement
    if (!stage || box.offsetWidth === 0) return
    const rect = stage.getBoundingClientRect()
    const own = this.#ownWidth() / box.offsetWidth
    const view = this.#view.peek()
    this.#view.set(
      zoomAt(
        { ...view, x: view.x + moved.x, y: view.y + moved.y },
        clamp(scale, 1, Math.max(LEAST_MAX, own * 2)),
        at ? { x: at.x - rect.left - rect.width / 2, y: at.y - rect.top - rect.height / 2 } : { x: 0, y: 0 },
        { width: box.offsetWidth, height: box.offsetHeight },
        rect,
        glides,
      ),
    )
  }

  #move(x: number, y: number, glides: boolean): void {
    this.#zoom(this.#view.peek().scale, undefined, glides, { x, y })
  }

  #followPointers(box: HTMLElement, until: AddEventListenerOptions): void {
    const pointers = new Map<number, Point>()
    let dragged = false
    let clickedAt = Number.NEGATIVE_INFINITY
    box.addEventListener(
      "pointerdown",
      (event) => {
        if (event.button !== 0) return
        if (pointers.size === 0) dragged = false
        pointers.set(event.pointerId, pointAt(event))
        // Followed outside the photo too.
        box.setPointerCapture(event.pointerId)
      },
      until,
    )
    box.addEventListener(
      "pointermove",
      (event) => {
        const from = pointers.get(event.pointerId)
        if (!from) return
        const to = pointAt(event)
        const [other] = [...pointers].flatMap(([id, point]) => (id === event.pointerId ? [] : [point]))
        if (!dragged && !other && Math.hypot(to.x - from.x, to.y - from.y) < DRAG_PX) return
        dragged = true
        pointers.set(event.pointerId, to)
        const { scale } = this.#view.peek()
        if (!other) {
          if (scale > 1) this.#move(to.x - from.x, to.y - from.y, false)
          return
        }
        // Two fingers: the photo stays under both.
        const spread = Math.hypot(to.x - other.x, to.y - other.y) / Math.max(1, Math.hypot(from.x - other.x, from.y - other.y))
        const middle = { x: (to.x + other.x) / 2, y: (to.y + other.y) / 2 }
        this.#zoom(scale * spread, middle, false, { x: (to.x - from.x) / 2, y: (to.y - from.y) / 2 })
      },
      until,
    )
    for (const type of ["pointerup", "pointercancel"] as const) {
      box.addEventListener(type, (event) => void pointers.delete(event.pointerId), until)
    }
    box.addEventListener(
      "click",
      (event) => {
        if (dragged || event.timeStamp - clickedAt < DOUBLE_CLICK_MS) return
        clickedAt = event.timeStamp
        const own = this.#ownWidth() / box.offsetWidth
        this.#zoom(this.#view.peek().scale > 1 ? 1 : Math.max(2, own), pointAt(event), true)
      },
      until,
    )
    // The browser's own drag of the image would end this one. The whole photo can still be dragged out.
    box.addEventListener(
      "dragstart",
      (event) => {
        if (this.#view.peek().scale > 1) event.preventDefault()
      },
      until,
    )
  }

  #followWheel(area: HTMLElement, until: AddEventListenerOptions): void {
    area.addEventListener(
      "wheel",
      (event) => {
        const unit = event.deltaMode === 1 ? LINE_PX : 1
        const { scale } = this.#view.peek()
        // A trackpad's pinch comes as the wheel with Ctrl, which would zoom the page.
        if (event.ctrlKey) this.#zoom(scale * Math.exp(-clamp(event.deltaY * unit, -WHEEL_PX, WHEEL_PX) / 100), pointAt(event), false)
        else if (scale > 1) this.#move(-event.deltaX * unit, -event.deltaY * unit, false)
        else return
        event.preventDefault()
      },
      until,
    )
    let from = 1
    area.addEventListener(
      "gesturestart",
      (event) => {
        from = this.#view.peek().scale
        event.preventDefault()
      },
      until,
    )
    area.addEventListener(
      "gesturechange",
      (event) => {
        const gesture = event as GestureEvent
        this.#zoom(from * gesture.scale, pointAt(gesture), false)
        event.preventDefault()
      },
      until,
    )
  }
}
