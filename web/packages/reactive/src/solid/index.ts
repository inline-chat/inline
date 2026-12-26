/**
 * Solid 2 bindings for @inline/reactive. This directory is the one place in
 * web/ where view-framework effects are written. See web/docs/reactivity.md
 * ("Bindings") and web/docs/views.md.
 *
 * - Views read `signal.get()` anywhere a Solid computation runs (JSX, a
 *   memo, an effect's compute) and update when it changes. No hook needed.
 * - `createModel` and `createDerivedModel` own a view model or controller.
 * - `attach` hands a DOM element to a controller.
 *
 * How tracking works: a `get()` made inside a Solid computation, outside our
 * own graph, subscribes that computation through one Solid signal per
 * source (a mirror). Each read holds the mirror until its run is cleaned up;
 * the mirror is released a microtask after the last hold goes. Importing
 * this module installs the hook.
 */

import { createEffect, createMemo, createSignal, getObserver, getOwner, onCleanup, onSettled, untrack, type Accessor } from "solid-js"
import { effect, scoped, setForeignReadHook, untracked, type Dispose, type ReadSignal } from "../signals"

// ---------------------------------------------------------------------------
// Tracking

type Mirror = { read: () => unknown; stop: Dispose; readers: number; releasing: boolean }
const mirrors = new Map<ReadSignal<unknown>, Mirror>()

const mirrorOf = (source: ReadSignal<unknown>): Mirror => {
  let mirror = mirrors.get(source)
  if (mirror) return mirror
  // Written from our effect, which may run while Solid is evaluating a component.
  // The name is what Solid's diagnostics call it ("STRICT_READ_UNTRACKED ... read directly in <Row>").
  const [version, setVersion] = createSignal(0, { ownedWrite: true, name: "@inline/reactive signal" })
  let first = true
  // A root effect: a mirror outlives the computation that created it.
  const stop = untracked(() =>
    effect(() => {
      try {
        source.get()
      } catch {
        // The error reaches the view through its own read.
      }
      if (first) {
        first = false
        return
      }
      setVersion((v) => v + 1)
    }),
  )
  mirror = { read: version, stop, readers: 0, releasing: false }
  mirrors.set(source, mirror)
  return mirror
}

const releaseLater = (source: ReadSignal<unknown>, mirror: Mirror) => {
  if (mirror.releasing) return
  mirror.releasing = true
  queueMicrotask(() => {
    mirror.releasing = false
    if (mirror.readers > 0 || mirrors.get(source) !== mirror) return
    mirror.stop()
    mirrors.delete(source)
  })
}

/** Development builds and tests: report a read that freezes (see the hook). */
const DEV = import.meta.env?.DEV === true

setForeignReadHook((source) => {
  if (getObserver() === null) {
    // Not tracked. In a component body that is the read-once mistake: the value never updates.
    // Solid reports it for its own signals only, so in development read the mirror here and let
    // Solid decide (it stays quiet inside `untrack`, event handlers and other untracked code).
    if (DEV && getOwner() !== null) {
      const mirror = mirrorOf(source)
      mirror.read()
      if (mirror.readers === 0) releaseLater(source, mirror)
    }
    return
  }
  const mirror = mirrorOf(source)
  mirror.read()
  // Every read holds the mirror until that run is cleaned up. Solid 2 runs a
  // computation's new run before the previous run's cleanups, so a flag per
  // computation would drop a reader that is still live.
  mirror.readers++
  onCleanup(() => {
    mirror.readers--
    if (mirror.readers === 0) releaseLater(source, mirror)
  })
}, () => getObserver() !== null)

/** Mirrors alive now (tests). */
export const liveMirrors = () => mirrors.size

/** Debug: readers of a signal's mirror, or -1 without one. */
export const mirrorReaders = (source: ReadSignal<unknown>) => mirrors.get(source)?.readers ?? -1

// ---------------------------------------------------------------------------
// Models

const build = <T>(factory: () => T): [T, Dispose] => {
  // A root scope of ours: the model's effects belong to it, not to whatever
  // effect or computation happens to be running.
  const [value, disposeScope] = untracked(() => scoped(factory))
  let disposed = false
  return [
    value,
    () => {
      if (disposed) return
      disposed = true
      disposeScope()
      const disposable = value as { dispose?: unknown } | null | undefined
      if (disposable && typeof disposable.dispose === "function") (disposable.dispose as () => void)()
    },
  ]
}

/**
 * Create a view model or controller for the component's lifetime and dispose
 * it with the component. Effects the factory creates are owned by the model;
 * a `dispose()` method on the model is called too.
 *
 * The factory runs once, untracked: what it reads from props is read once.
 * When a prop the model is built from can change while the component stays,
 * use `createDerivedModel`, or key the component on it (`<Show keyed>`).
 */
export function createModel<T>(factory: () => T): T {
  const [value, dispose] = untrack(() => build(factory))
  onCleanup(dispose)
  return value
}

/**
 * Like `createModel`, but the factory tracks what it reads from props (and
 * other Solid state): when that changes, a new model is built and the old
 * one disposed. Reads of our signals inside the factory are not tracked.
 */
export function createDerivedModel<T>(factory: () => T): Accessor<T> {
  return createMemo(() => {
    const [value, dispose] = build(factory)
    onCleanup(dispose)
    return value
  })
}

// ---------------------------------------------------------------------------
// Elements

/** Something that takes a DOM element and lets go of it when the cleanup runs. */
export type ElementController<E extends Element> =
  | { attach(element: E): void | Dispose }
  | ((element: E) => void | Dispose)

/**
 * A ref for `controller`: `<div ref={attach(controller.scroller)} />`. The
 * element is handed over once it is in the document (Solid runs refs before
 * insertion) and let go when its owner (component, row, branch) is disposed.
 * Call it in JSX or the component body, not in an event handler.
 */
export function attach<E extends Element>(controller: ElementController<E> | null | undefined): (element: E) => void {
  let element: E | undefined
  if (controller) {
    onSettled(() => {
      const target = element
      if (target === undefined) return
      // Untracked for Solid and for us: what the controller reads while it wires the element must
      // not subscribe this callback, or a change would attach the element again.
      const cleanup = untrack(() => untracked(() => (typeof controller === "function" ? controller(target) : controller.attach(target))))
      return typeof cleanup === "function" ? cleanup : undefined
    })
  }
  return (next) => {
    element = next
  }
}

/**
 * A ref for a controller that can change while the element stays:
 * `<span ref={attachCurrent(() => box.source().part)} />`. The element is
 * handed to the current controller once it is in the document; when the
 * function returns another controller, the old one lets go and the new one
 * takes the same element (no remount, so nothing inside it is rebuilt). What
 * the function reads is tracked; what a controller reads while attaching is
 * not. Call it in JSX or the component body, not in an event handler.
 */
export function attachCurrent<E extends Element>(current: () => ElementController<E> | null | undefined): (element: E) => void {
  let element: E | undefined
  createEffect(current, (controller) => {
    const target = element
    if (target === undefined || !controller) return
    const cleanup = untrack(() => untracked(() => (typeof controller === "function" ? controller(target) : controller.attach(target))))
    return typeof cleanup === "function" ? cleanup : undefined
  })
  return (next) => {
    element = next
  }
}

export { Contained } from "./contained"
