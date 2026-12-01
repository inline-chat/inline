/**
 * SPIKE: Solid 2 bindings for @inline/reactive. Views read `signal.get()`
 * directly in JSX: a read inside a Solid computation subscribes that
 * computation through one Solid mirror per signal. Each read holds the
 * mirror until its run is cleaned up; the mirror is released a microtask
 * after the last hold goes.
 */
import { createSignal, getObserver, onCleanup } from "solid-js"
import { effect, setForeignReadHook, untracked, type Dispose, type ReadSignal } from "../signals"

type Mirror = { read: () => unknown; stop: Dispose; readers: number; releasing: boolean }
const mirrors = new Map<ReadSignal<unknown>, Mirror>()
/** True while a mirror's own effect reads its source: that read is ours, not a view's. */
let mirroring = false

const mirrorOf = (source: ReadSignal<unknown>): Mirror => {
  let mirror = mirrors.get(source)
  if (mirror) return mirror
  const [version, setVersion] = createSignal(0, { ownedWrite: true } as never)
  let first = true
  const stop = untracked(() =>
    effect(() => {
      mirroring = true
      try {
        source.get()
      } catch {
        // The error reaches the view through its own read.
      } finally {
        mirroring = false
      }
      if (first) {
        first = false
        return
      }
      setVersion((v: number) => v + 1)
    }),
  )
  mirror = { read: version as () => unknown, stop, readers: 0, releasing: false }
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

let installed = false
/** Let Solid computations track every `get()` of our signals. Call once at startup. */
export const installSolidTracking = () => {
  if (installed) return
  installed = true
  setForeignReadHook((source) => {
    if (mirroring) return
    if (getObserver() === null) return
    const mirror = mirrorOf(source)
    mirror.read()
    // Every read holds the mirror until that run is cleaned up. Solid 2 re-runs a computation
    // before the previous run's cleanups, so a per-computation flag would drop a live reader.
    mirror.readers++
    onCleanup(() => {
      mirror.readers--
      if (mirror.readers === 0) releaseLater(source, mirror)
    })
  })
}

/** Mirrors alive now (tests). */
export const liveMirrors = () => mirrors.size

/** Debug: readers of a signal's mirror, or -1 without one. */
export const mirrorReaders = (source: ReadSignal<unknown>) => mirrors.get(source)?.readers ?? -1
