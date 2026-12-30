/**
 * Binds a workspace to a session history (the address bar), both ways.
 *
 * ## Back and Forward policy
 *
 * The address bar shows the focused pane's destination. Every browser history
 * entry the app creates is stamped with the pane and pane-history entry it
 * shows. Browser Back and Forward replay those entries:
 *
 * 1. Navigating the focused pane (`open` here, or in another pane that takes
 *    focus) pushes one browser entry. `replace` replaces it. Navigating a pane
 *    that does not take focus does not touch browser history.
 * 2. Focusing another pane, or closing one, replaces the current browser entry
 *    so the URL shows the newly focused pane. It adds no entry.
 * 3. Browser Back or Forward onto a stamped entry moves that entry's pane to
 *    that entry and focuses the pane. With one pane, browser Back and Forward
 *    are exactly the pane's Back and Forward. With two, they walk the user's
 *    visits in order and focus follows, so the pane that moves is always the
 *    focused one.
 * 4. A stamped entry whose pane was closed, or whose pane entry fell off the
 *    history cap, opens its URL in that pane if it is still there, otherwise
 *    in the focused pane.
 * 5. An entry the app did not stamp (first load, a typed URL, a link from
 *    elsewhere) opens its URL in the focused pane and is stamped in place. The
 *    root path `/` and malformed paths keep the restored workspace and show
 *    its URL instead.
 * 6. The in-app Back and Forward commands act on the focused pane only. When
 *    the neighboring browser entry is that pane's neighboring entry, they move
 *    the browser (`history.go`) so the two stay in step; otherwise they move
 *    the pane and replace the current browser entry. Going back over several
 *    entries at once is the same, when all of them are the pane's.
 * 7. A browser traversal (`history.go`) is asynchronous: its `popstate`
 *    arrives on a later task. So the in-app commands move the pane at once,
 *    expect the traversal's `popstate` (and do not apply it again), and hold
 *    any address-bar write made meanwhile (a click right after Back) until
 *    the traversal has landed, then replay those writes in order. Writing
 *    during a pending traversal would race it (tweb's
 *    `appNavigationController` serializes for the same reason). A traversal
 *    that never answers is given up after a second.
 *
 * 8. Back or Forward with something open over the page (a question, a menu,
 *    the photo viewer) closes that and stays (`closeOnTop`): the browser is
 *    taken back to where it was.
 *
 * The app adds no entries the user did not cause (no guard entries), so
 * browser Back leaves the app only from the first entry of the app's own
 * session history, which is what a user expects. Browsers also skip entries
 * pushed without a user gesture, which rules out guard tricks anyway. The one
 * exception is a real place: on a phone the chat list goes under a chat that
 * was opened by its address (`ShellModel`, which asks `hasEarlier` first).
 */

import type { Destination } from "./destination"
import type { HistoryAdapter, HistoryLocation } from "./history"
import { decodeAppPath, encodeDestination, sameDestination } from "./url"
import type { EntryId, PaneId, Workspace, WorkspaceChange } from "./workspace"

/** What the app stores in `history.state`. */
export type HistoryStamp = {
  /** Workspace ID. */
  readonly ws: string
  readonly pane: PaneId
  readonly entry: EntryId
  /** Increases with every entry this app creates; orders entries. */
  readonly seq: number
}

export type HistoryState = { readonly inline: HistoryStamp }

export const readStamp = (state: unknown): HistoryStamp | undefined => {
  if (typeof state !== "object" || state === null) return undefined
  const stamp = (state as { inline?: unknown }).inline
  if (typeof stamp !== "object" || stamp === null) return undefined
  const { ws, pane, entry, seq } = stamp as Record<string, unknown>
  if (typeof ws !== "string" || typeof pane !== "string" || typeof entry !== "string" || typeof seq !== "number") {
    return undefined
  }
  return { ws, pane, entry, seq }
}

export type HistoryBinding = {
  /** The in-app Back command for the focused pane. */
  back(): boolean
  /** The in-app Forward command for the focused pane. */
  forward(): boolean
  /** Take the focused pane back to an earlier entry, over all those between: leaving Settings from one of its pages. */
  backTo(entry: EntryId): boolean
  /** Whether this tab's history has an entry of the app before the current one, also from before a reload. */
  hasEarlier(): boolean
  dispose(): void
}

export type HistoryBindingOptions = {
  /** Clock for entry sequence numbers. Defaults to `Date.now`. */
  readonly now?: () => number
  /** Timer for giving up on a traversal that never answers. Returns the cancel function. */
  readonly setTimeout?: (fn: () => void, ms: number) => () => void
  /**
   * Where the stamps of the browser entries this tab made survive a reload
   * (the app uses `sessionStorage`, which has the same per-tab life as the
   * browser's history). Without it, in-app Back after a reload cannot tell
   * the browser's previous entry from another pane's and would rewrite the
   * current entry instead of going back to it.
   */
  readonly memory?: { read(): unknown; write(value: unknown): void }
  /** Close what is open over the page. False when nothing is. */
  readonly closeOnTop?: () => boolean
}

/** Stamps kept in `memory`: the newest ones, and the current one last. */
const REMEMBERED_STAMPS = 200

/** How long an in-app Back or Forward waits for the browser's `popstate` before writing again. */
export const TRAVERSAL_TIMEOUT_MS = 1_000

type Write = { readonly mode: "push" | "replace"; readonly path: string; readonly stamp: HistoryStamp }

const defaultSetTimeout = (fn: () => void, ms: number) => {
  const id = globalThis.setTimeout(fn, ms)
  return () => globalThis.clearTimeout(id)
}

export const bindWorkspaceToHistory = (
  workspace: Workspace,
  history: HistoryAdapter,
  options: HistoryBindingOptions = {},
): HistoryBinding => {
  const now = options.now ?? Date.now
  const setTimer = options.setTimeout ?? defaultSetTimeout
  let lastSeq = 0
  /** Sequence numbers of the entries our own pending traversals will land on, in order. */
  let expected: number[] = []
  /** Address-bar writes held while a traversal is pending. */
  let held: Write[] = []
  let cancelTimeout: (() => void) | undefined
  /** The entry our latest traversal lands on: where held writes start from. */
  let traversalTarget: number | undefined
  let applying = false
  /** Stamps of the entries this binding knows about, by sequence number. */
  const known = new Map<number, HistoryStamp>()
  let currentSeq: number | undefined
  {
    const saved = (() => {
      try {
        return options.memory?.read()
      } catch {
        return undefined
      }
    })()
    const workspaceId = workspace.state.peek().id
    if (Array.isArray(saved)) {
      for (const value of saved) {
        const stamp = readStamp({ inline: value })
        if (stamp && stamp.ws === workspaceId) {
          known.set(stamp.seq, stamp)
          lastSeq = Math.max(lastSeq, stamp.seq)
        }
      }
      // An address opened in the tab (not a reload) took the place of what was ahead of the entry it was on.
      const last = readStamp({ inline: saved.at(-1) })
      if (last?.ws === workspaceId && readStamp(history.current().state)?.ws !== workspaceId) {
        for (const seq of Array.from(known.keys())) if (seq > last.seq) known.delete(seq)
      }
    }
  }
  /** The browser is on the entry of `stamp`, which is kept last. */
  const remember = (stamp: HistoryStamp) => {
    known.set(stamp.seq, stamp)
    if (!options.memory) return
    const stamps = [...known.values()].sort((left, right) => left.seq - right.seq).slice(-REMEMBERED_STAMPS)
    try {
      options.memory.write([...stamps.filter(({ seq }) => seq !== stamp.seq), stamp])
    } catch {
      // Storage full or unavailable: Back after a reload falls back to moving the pane.
    }
  }

  const nextSeq = (): number => {
    lastSeq = Math.max(now(), lastSeq + 1)
    return lastSeq
  }

  const stampFor = (paneId: PaneId, seq: number): HistoryStamp | undefined => {
    const entry = workspace.currentEntry(paneId)
    if (!entry) return undefined
    return { ws: workspace.state.peek().id, pane: paneId, entry: entry.id, seq }
  }

  const perform = ({ mode, path, stamp }: Write) => {
    const state: HistoryState = { inline: stamp }
    if (mode === "push") {
      if (currentSeq !== undefined) {
        for (const key of Array.from(known.keys())) if (key > currentSeq) known.delete(key)
      }
      history.push(path, state)
    } else {
      history.replace(path, state)
    }
    remember(stamp)
    currentSeq = stamp.seq
  }

  const write = (mode: "push" | "replace") => {
    const paneId = workspace.focusedPaneId.peek()
    const destination = workspace.destination(paneId)
    // Replacing keeps the entry's place in the order; pushing makes a new one.
    const seq = mode === "replace" && currentSeq !== undefined ? currentSeq : nextSeq()
    const stamp = stampFor(paneId, seq)
    if (!destination || !stamp) return
    const next: Write = { mode, path: encodeDestination(destination), stamp }
    if (expected.length > 0) {
      // Rule 7: the browser is still traversing; write after it lands. A
      // later replace in the meantime replaces this entry (same sequence).
      held.push(next)
      currentSeq = seq
      return
    }
    perform(next)
  }

  /** The pending traversals have landed (or were given up): replay the held writes. */
  const settleTraversals = () => {
    cancelTimeout?.()
    cancelTimeout = undefined
    expected = []
    const writes = held
    held = []
    if (writes.length === 0) return
    // The held writes were made from where the traversals took the browser.
    if (traversalTarget !== undefined) currentSeq = traversalTarget
    for (const entry of writes) perform(entry)
  }

  const onChange = (change: WorkspaceChange) => {
    if (applying) return
    const focused = workspace.focusedPaneId.peek()
    switch (change.kind) {
      case "push":
        if (change.paneId === focused) write("push")
        break
      case "replace":
      case "move":
        if (change.paneId === focused) write("replace")
        break
      case "focus":
      case "layout":
        write("replace")
        break
    }
  }

  const apply = (fn: () => void) => {
    applying = true
    try {
      fn()
    } finally {
      applying = false
    }
  }

  const decode = (path: string): Destination | undefined => {
    const result = decodeAppPath(path)
    if (!result.ok || result.destination.kind === "empty") return undefined
    return result.destination
  }

  /** From the entry the browser went to, to the one the app is on. */
  const stepsBack = (from: number): number => {
    if (currentSeq === undefined || !known.has(currentSeq)) return 0
    const order = [...known.keys()].sort((left, right) => left - right)
    return order.indexOf(currentSeq) - order.indexOf(from)
  }

  /** Make the workspace show `location`; then make sure the entry carries a valid stamp. */
  const arrive = (location: HistoryLocation) => {
    const stamp = readStamp(location.state)
    if (expected.length > 0) {
      if (stamp && stamp.seq === expected[0]) {
        // Our own traversal: the pane already moved.
        expected.shift()
        lastSeq = Math.max(lastSeq, stamp.seq)
        remember(stamp)
        traversalTarget = stamp.seq
        if (expected.length === 0) settleTraversals()
        return
      }
      // Something else moved the browser meanwhile (the user's own Back): it wins.
      cancelTimeout?.()
      cancelTimeout = undefined
      expected = []
      held = []
    }
    traversalTarget = undefined
    const workspaceId = workspace.state.peek().id
    if (stamp && stamp.ws === workspaceId) {
      const steps = known.has(stamp.seq) ? stepsBack(stamp.seq) : 0
      if (steps !== 0 && options.closeOnTop?.()) {
        travel(currentSeq!, steps, () => {})
        return
      }
      lastSeq = Math.max(lastSeq, stamp.seq)
      const pane = workspace.pane(stamp.pane)
      if (pane && pane.entries.some((entry) => entry.id === stamp.entry)) {
        apply(() => {
          workspace.goToEntry(stamp.pane, stamp.entry, { focus: true })
        })
        remember(stamp)
        currentSeq = stamp.seq
        return
      }
      // Rule 4: the pane or its entry is gone; reopen the URL.
      const destination = decode(location.path)
      currentSeq = stamp.seq
      if (destination) {
        apply(() => {
          if (pane) workspace.openInPane(pane.id, destination, { focus: true })
          else workspace.open(destination)
        })
      }
      write("replace")
      return
    }
    // Rule 5: an entry the app did not make.
    currentSeq = undefined
    const destination = decode(location.path)
    if (destination && !sameDestination(destination, workspace.focusedDestination.peek())) {
      apply(() => {
        workspace.open(destination)
      })
    }
    write("replace")
  }

  /** Rule 7: move the pane now; the browser follows on a later task. */
  const travel = (seq: number, steps: number, move: () => void) => {
    apply(move)
    expected.push(seq)
    currentSeq = seq
    traversalTarget = seq
    cancelTimeout?.()
    cancelTimeout = setTimer(settleTraversals, TRAVERSAL_TIMEOUT_MS)
    history.go(steps)
  }

  const backTo = (entry: EntryId): boolean => {
    const paneId = workspace.focusedPaneId.peek()
    if (currentSeq !== undefined && held.length === 0) {
      const earlier = [...known.values()].filter(({ seq }) => seq < currentSeq!).sort((left, right) => right.seq - left.seq)
      const others = earlier.findIndex((stamp) => stamp.pane !== paneId)
      const steps = (others < 0 ? earlier : earlier.slice(0, others)).findIndex((stamp) => stamp.entry === entry) + 1
      if (steps > 0 && workspace.pane(paneId)?.entries.some(({ id }) => id === entry)) {
        travel(earlier[steps - 1]!.seq, -steps, () => workspace.goToEntry(paneId, entry))
        return true
      }
    }
    return workspace.goToEntry(paneId, entry)
  }

  const stepTo = (direction: -1 | 1): boolean => {
    const paneId = workspace.focusedPaneId.peek()
    const pane = workspace.pane(paneId)
    if (!pane) return false
    const target = pane.entries[pane.index + direction]
    if (!target) return false
    // With writes held behind a traversal the browser's entries are not settled: move the pane only.
    if (currentSeq !== undefined && held.length === 0) {
      const seqs = [...known.keys()].filter((seq) => (direction < 0 ? seq < currentSeq! : seq > currentSeq!))
      const neighbor = seqs.length > 0 ? known.get(direction < 0 ? Math.max(...seqs) : Math.min(...seqs)) : undefined
      if (neighbor && neighbor.pane === paneId && neighbor.entry === target.id) {
        travel(neighbor.seq, direction, () => {
          if (direction < 0) workspace.back(paneId)
          else workspace.forward(paneId)
        })
        return true
      }
    }
    return direction < 0 ? workspace.back(paneId) : workspace.forward(paneId)
  }

  const unsubscribeWorkspace = workspace.subscribe(onChange)
  const unlisten = history.listen(arrive)
  arrive(history.current())

  return {
    back: () => stepTo(-1),
    forward: () => stepTo(1),
    backTo,
    hasEarlier: () => currentSeq !== undefined && [...known.keys()].some((seq) => seq < currentSeq!),
    dispose: () => {
      cancelTimeout?.()
      unsubscribeWorkspace()
      unlisten()
    },
  }
}
