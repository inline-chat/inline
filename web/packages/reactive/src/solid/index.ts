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

import { createMemo, createSignal, getObserver, onCleanup, onSettled, untrack, type Accessor } from "solid-js"
import { effect, scoped, setForeignReadHook, untracked, type Dispose, type ReadSignal } from "../signals"

// ---------------------------------------------------------------------------
// Tracking

type Mirror = { read: () => unknown; stop: Dispose; readers: number; releasing: boolean }
const mirrors = new Map<ReadSignal<unknown>, Mirror>()

const mirrorOf = (source: ReadSignal<unknown>): Mirror => {
  let mirror = mirrors.get(source)
  if (mirror) return mirror
  // Written from our effect, which may run while Solid is evaluating a component.
  const [version, setVersion] = createSignal(0, { ownedWrite: true })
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

setForeignReadHook((source) => {
  if (getObserver() === null) return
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
