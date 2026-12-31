import { chatId } from "@inline/ids"
import { describe, expect, test } from "vitest"
import type { Destination } from "./destination"
import { createMemoryHistory, type MemoryHistory } from "./history"
import { bindWorkspaceToHistory, readStamp } from "./history-binding"
import { restoreWorkspace, serializeWorkspace } from "./persistence"
import { Workspace } from "./workspace"

const chat = (id: string): Destination => ({ kind: "chat", chatId: chatId(id) })

const setup = (path = "/", workspace = new Workspace({ createId: () => "ws" })) => {
  const history = createMemoryHistory(path)
  let clock = 1000
  const binding = bindWorkspaceToHistory(workspace, history, { now: () => clock++ })
  return { workspace, history, binding }
}

const paths = (history: MemoryHistory) => history.entries().map((e) => e.path)
const shown = (workspace: Workspace) => workspace.panes.peek().map((p) => workspace.destination(p.id))
const [left, right] = [0, 1]
const paneId = (workspace: Workspace, index: number) => workspace.panes.peek()[index]?.id ?? ""

describe("address bar mirrors the focused pane", () => {
  test("first load at / stamps the entry without adding one", () => {
    const { history, workspace } = setup("/")
    expect(paths(history)).toEqual(["/"])
    const stamp = readStamp(history.current().state)
    expect(stamp).toMatchObject({ ws: "ws", pane: workspace.focusedPaneId.peek() })
  })

  test("first load at a chat URL opens it in the focused pane", () => {
    const restored = new Workspace({ createId: () => "ws", initial: chat("1") })
    const { history, workspace } = setup("/c/5", restored)
    expect(workspace.focusedDestination.peek()).toEqual(chat("5"))
    // The pane can go back to what was restored; the browser has one entry.
    expect(workspace.canGoBack.peek()).toBe(true)
    expect(paths(history)).toEqual(["/c/5"])
  })

  test("first load at / or a broken URL keeps the restored workspace and shows its URL", () => {
    for (const path of ["/", "/nope", "/c/abc"]) {
      const restored = new Workspace({ createId: () => "ws", initial: chat("1") })
      const { history, workspace } = setup(path, restored)
      expect(workspace.focusedDestination.peek()).toEqual(chat("1"))
      expect(paths(history)).toEqual(["/c/1"])
    }
  })

  test("each navigation of the focused pane adds one entry; replace adds none", () => {
    const { history, workspace } = setup()
    workspace.open(chat("1"))
    workspace.open(chat("2"))
    workspace.replace({ kind: "message", chatId: chatId("2"), messageId: "9" as never })
    expect(paths(history)).toEqual(["/", "/c/1", "/c/2/m/9"])
  })

  test("navigating a pane that is not focused leaves the address bar alone", () => {
    const { history, workspace } = setup()
    workspace.open(chat("1"))
    workspace.open(chat("2"), { intent: "otherPane", focus: false })
    workspace.openInPane(paneId(workspace, right), chat("3"), { focus: false })
    expect(paths(history)).toEqual(["/", "/c/1"])
    expect(history.current().path).toBe("/c/1")
  })

  test("focusing another pane replaces the entry; it does not add one", () => {
    const { history, workspace } = setup()
    workspace.open(chat("1"))
    workspace.open(chat("2"), { intent: "otherPane" })
    expect(paths(history)).toEqual(["/", "/c/1", "/c/2"])
    workspace.focus(paneId(workspace, left))
    expect(paths(history)).toEqual(["/", "/c/1", "/c/1"])
    workspace.closePane(paneId(workspace, right))
    expect(paths(history)).toEqual(["/", "/c/1", "/c/1"])
  })
})

describe("browser Back and Forward", () => {
  test("with one pane they are exactly the pane's back and forward", () => {
    const { history, workspace } = setup()
    for (const id of ["1", "2", "3"]) workspace.open(chat(id))
    history.back()
    expect(workspace.focusedDestination.peek()).toEqual(chat("2"))
    history.back()
    history.back()
    expect(workspace.focusedDestination.peek()).toEqual({ kind: "empty" })
    expect(workspace.canGoBack.peek()).toBe(false)
    history.forward()
    expect(workspace.focusedDestination.peek()).toEqual(chat("1"))
    // A new navigation drops forward entries in both.
    workspace.open(chat("9"))
    expect(paths(history)).toEqual(["/", "/c/1", "/c/9"])
    expect(workspace.canGoForward.peek()).toBe(false)
    expect(workspace.focusedPane.peek().entries.map((e) => e.destination)).toEqual([
      { kind: "empty" },
      chat("1"),
      chat("9"),
    ])
  })

  test("the app adds no entries the user did not cause", () => {
    const { history, workspace } = setup()
    workspace.open(chat("1"))
    history.back()
    history.forward()
    workspace.focus(paneId(workspace, left))
    expect(paths(history)).toEqual(["/", "/c/1"])
  })

  test("across panes they walk visits in order and focus the pane that moves", () => {
    const { history, workspace } = setup()
    workspace.open(chat("1"))
    workspace.open(chat("2"))
    workspace.open(chat("10"), { intent: "otherPane" })
    workspace.open(chat("11"))
    expect(paths(history)).toEqual(["/", "/c/1", "/c/2", "/c/10", "/c/11"])

    history.back()
    expect(shown(workspace)).toEqual([chat("2"), chat("10")])
    expect(workspace.focusedPaneId.peek()).toBe(paneId(workspace, right))

    history.back()
    expect(shown(workspace)).toEqual([chat("2"), chat("10")])
    expect(workspace.focusedPaneId.peek()).toBe(paneId(workspace, left))

    history.back()
    expect(shown(workspace)).toEqual([chat("1"), chat("10")])

    history.forward()
    history.forward()
    expect(shown(workspace)).toEqual([chat("2"), chat("10")])
    expect(workspace.focusedPaneId.peek()).toBe(paneId(workspace, right))
    history.forward()
    expect(shown(workspace)).toEqual([chat("2"), chat("11")])
  })

  test("an entry whose pane was closed opens its URL in the focused pane", () => {
    const { history, workspace } = setup()
    workspace.open(chat("1"))
    workspace.open(chat("10"), { intent: "otherPane" })
    workspace.open(chat("11"))
    workspace.focus(paneId(workspace, left))
    workspace.closePane(paneId(workspace, right))
    expect(paths(history)).toEqual(["/", "/c/1", "/c/10", "/c/1"])
    history.back()
    expect(shown(workspace)).toEqual([chat("10")])
    expect(workspace.focusedPane.peek().entries.map((e) => e.destination)).toEqual([
      { kind: "empty" },
      chat("1"),
      chat("10"),
    ])
    // The entry now belongs to the surviving pane.
    expect(readStamp(history.current().state)).toMatchObject({
      pane: paneId(workspace, left),
      entry: workspace.currentEntry()?.id,
    })
  })

  test("an entry that fell off the history cap reopens its URL in its pane", () => {
    const workspace = new Workspace({ createId: () => "ws", historyLimit: 2 })
    const { history } = setup("/", workspace)
    for (const id of ["1", "2", "3"]) workspace.open(chat(id))
    history.go(-2)
    expect(workspace.focusedDestination.peek()).toEqual(chat("1"))
    expect(readStamp(history.current().state)?.entry).toBe(workspace.currentEntry()?.id)
  })

  test("an entry the app did not make opens its URL in the focused pane", () => {
    const { history, workspace } = setup()
    workspace.open(chat("1"))
    history.push("/c/7", { inline: { ws: "another-session", pane: "p1", entry: "e1", seq: 1 } })
    history.push("/c/8", null)
    history.back()
    expect(workspace.focusedDestination.peek()).toEqual(chat("7"))
    expect(readStamp(history.current().state)?.ws).toBe("ws")
  })
})

describe("in-app Back and Forward", () => {
  test("move the browser too while the two are in step", () => {
    const { history, workspace, binding } = setup()
    workspace.open(chat("1"))
    workspace.open(chat("2"))
    expect(binding.back()).toBe(true)
    expect(history.index()).toBe(1)
    expect(workspace.focusedDestination.peek()).toEqual(chat("1"))
    expect(binding.forward()).toBe(true)
    expect(history.index()).toBe(2)
    expect(workspace.focusedDestination.peek()).toEqual(chat("2"))
  })

  test("act on the focused pane only, replacing the entry when out of step", () => {
    const { history, workspace, binding } = setup()
    workspace.open(chat("1"))
    workspace.open(chat("2"))
    workspace.open(chat("10"), { intent: "otherPane" })
    workspace.focus(paneId(workspace, left))
    // Focusing replaced the current entry with the left pane's /c/2, so the
    // previous browser entry (also /c/2) is not the pane's previous entry.
    expect(binding.back()).toBe(true)
    expect(shown(workspace)).toEqual([chat("1"), chat("10")])
    expect(binding.back()).toBe(true)
    expect(shown(workspace)).toEqual([{ kind: "empty" }, chat("10")])
    expect(binding.back()).toBe(false)
    expect(history.current().path).toBe("/")
  })

  test("do nothing at the ends", () => {
    const { binding } = setup()
    expect(binding.back()).toBe(false)
    expect(binding.forward()).toBe(false)
  })
})

describe("reload", () => {
  test("restored workspace and surviving browser entries stay in step", () => {
    const first = setup()
    first.workspace.open(chat("1"))
    first.workspace.open(chat("2"))
    first.workspace.open(chat("10"), { intent: "otherPane" })
    first.history.back()
    const saved = serializeWorkspace(first.workspace)
    first.binding.dispose()

    // Same session history, new page: the workspace comes back from storage.
    const workspace = restoreWorkspace(saved)
    bindWorkspaceToHistory(workspace, first.history)
    expect(shown(workspace)).toEqual([chat("2"), chat("10")])
    expect(workspace.focusedPaneId.peek()).toBe(paneId(workspace, left))
    first.history.back()
    expect(shown(workspace)).toEqual([chat("1"), chat("10")])
    first.history.forward()
    first.history.forward()
    expect(workspace.focusedPaneId.peek()).toBe(paneId(workspace, right))
  })

  test("dispose stops both directions", () => {
    const { history, workspace, binding } = setup()
    binding.dispose()
    workspace.open(chat("1"))
    expect(paths(history)).toEqual(["/"])
    history.push("/c/2", null)
    history.push("/c/3", null)
    history.back()
    expect(workspace.focusedDestination.peek()).toEqual(chat("1"))
  })
})

/**
 * A browser-like history: `go` is a traversal that runs later (a task),
 * with its `popstate`; `push` and `replace` apply at once. `deliver` runs
 * the queued traversals, as the browser does on its next turn.
 */
const deferredHistory = (path = "/") => {
  const inner = createMemoryHistory(path)
  const queued: number[] = []
  const history = {
    ...inner,
    go: (delta: number) => {
      queued.push(delta)
    },
    deliver: () => {
      while (queued.length > 0) inner.go(queued.shift()!)
    },
    pending: () => queued.length,
  }
  return { history, inner }
}

describe("in-app Back with an asynchronous browser traversal", () => {
  const deferredSetup = (closeOnTop?: () => boolean) => {
    const { history, inner } = deferredHistory("/")
    const workspace = new Workspace({ createId: () => "ws" })
    let clock = 1000
    const timers: (() => void)[] = []
    const binding = bindWorkspaceToHistory(workspace, history, {
      ...(closeOnTop ? { closeOnTop } : {}),
      now: () => clock++,
      setTimeout: (fn) => {
        timers.push(fn)
        return () => {
          const index = timers.indexOf(fn)
          if (index >= 0) timers.splice(index, 1)
        }
      },
    })
    const fireTimers = () => {
      for (const fn of timers.splice(0)) fn()
    }
    return { workspace, history, inner, binding, fireTimers }
  }

  test("the browser's Back with a question open closes the question and stays; the next one goes back", () => {
    let open = 0
    const { workspace, history, inner } = deferredSetup(() => open > 0 && open-- > 0)
    for (const id of ["1", "2", "3"]) workspace.open(chat(id))
    open = 2
    // One entry back, then two at once from the button's own menu.
    for (const steps of [-1, -2]) {
      history.go(steps)
      history.deliver()
      expect(workspace.focusedDestination.peek()).toEqual(chat("3"))
      expect(inner.current().path).toBe("/c/3")
    }
    expect(open).toBe(0)
    history.go(-1)
    history.deliver()
    expect(workspace.focusedDestination.peek()).toEqual(chat("2"))
    open = 1
    history.go(1)
    history.deliver()
    expect([workspace.focusedDestination.peek(), inner.current().path]).toEqual([chat("2"), "/c/2"])
    // A click right after is written where the app is.
    workspace.open(chat("4"))
    expect(paths(inner)).toEqual(["/", "/c/1", "/c/2", "/c/4"])
  })

  test("a click before the traversal lands is not undone by it", () => {
    const { workspace, history, inner, binding } = deferredSetup()
    workspace.open(chat("1"))
    workspace.open(chat("2"))
    expect(binding.back()).toBe(true)
    // Back shows at once, before the browser catches up.
    expect(workspace.focusedDestination.peek()).toEqual(chat("1"))
    workspace.open(chat("3"))
    history.deliver()
    expect(workspace.focusedDestination.peek()).toEqual(chat("3"))
    expect(inner.current().path).toBe("/c/3")
    expect(paths(inner)).toEqual(["/", "/c/1", "/c/3"])
    // And Back from there is chat 1, in the pane and the address bar.
    expect(binding.back()).toBe(true)
    history.deliver()
    expect(workspace.focusedDestination.peek()).toEqual(chat("1"))
    expect(inner.current().path).toBe("/c/1")
  })

  test("Back pressed twice before the browser answers goes back two entries", () => {
    const { workspace, history, inner, binding } = deferredSetup()
    workspace.open(chat("1"))
    workspace.open(chat("2"))
    workspace.open(chat("3"))
    binding.back()
    binding.back()
    expect(workspace.focusedDestination.peek()).toEqual(chat("1"))
    history.deliver()
    expect(workspace.focusedDestination.peek()).toEqual(chat("1"))
    expect(inner.current().path).toBe("/c/1")
    expect(binding.forward()).toBe(true)
    history.deliver()
    expect(workspace.focusedDestination.peek()).toEqual(chat("2"))
    expect(inner.current().path).toBe("/c/2")
  })

  test("the user's own browser Back while nothing is pending still moves the pane", () => {
    const { workspace, inner } = deferredSetup()
    workspace.open(chat("1"))
    workspace.open(chat("2"))
    inner.back()
    expect(workspace.focusedDestination.peek()).toEqual(chat("1"))
  })

  test("a traversal that never answers is given up, and the held writes land", () => {
    const { workspace, history, inner, binding, fireTimers } = deferredSetup()
    workspace.open(chat("1"))
    workspace.open(chat("2"))
    binding.back()
    workspace.open(chat("3"))
    expect(inner.current().path).toBe("/c/2")
    // The browser drops the traversal; after the timeout the click is written.
    history.go = () => {}
    fireTimers()
    expect(inner.current().path).toBe("/c/3")
    expect(workspace.focusedDestination.peek()).toEqual(chat("3"))
  })

  test("a focus change while Back is pending is written after the browser lands", () => {
    const { workspace, history, inner, binding } = deferredSetup()
    workspace.open(chat("1"))
    workspace.open(chat("2"))
    workspace.open(chat("5"), { intent: "otherPane" })
    // Focus the left pane (an entry replace), go Back in it, then focus right again.
    workspace.focus(paneId(workspace, left))
    expect(inner.current().path).toBe("/c/2")
    expect(binding.back()).toBe(true)
    workspace.focus(paneId(workspace, right))
    history.deliver()
    expect(inner.current().path).toBe("/c/5")
    expect(shown(workspace)).toEqual([chat("1"), chat("5")])
  })
})

describe("after a reload", () => {
  test("in-app Back goes back through the browser's entries instead of rewriting them", () => {
    const history = createMemoryHistory("/")
    let clock = 1000
    let stored: unknown
    const memory = { read: () => stored, write: (value: unknown) => void (stored = value) }
    const first = new Workspace({ createId: () => "ws" })
    const before = bindWorkspaceToHistory(first, history, { now: () => clock++, memory })
    first.open(chat("1"))
    first.open(chat("2"))
    first.open(chat("3"))
    const saved = serializeWorkspace(first)
    before.dispose()

    // The page reloads: the workspace comes back from storage, the browser keeps its entries.
    const workspace = restoreWorkspace(saved)
    const binding = bindWorkspaceToHistory(workspace, history, { now: () => clock++, memory })
    expect(binding.back()).toBe(true)
    expect(workspace.focusedDestination.peek()).toEqual(chat("2"))
    expect(paths(history)).toEqual(["/", "/c/1", "/c/2", "/c/3"])
    expect(history.current().path).toBe("/c/2")
    // Browser Forward returns to the entry the reload was on.
    history.forward()
    expect(workspace.focusedDestination.peek()).toEqual(chat("3"))
  })
})

describe("an address opened in the tab after going back", () => {
  test("in-app Back counts no entries the browser dropped, so it stays in the app", () => {
    const history = createMemoryHistory("https://elsewhere")
    let clock = 1000
    let stored: unknown
    const memory = { read: () => stored, write: (value: unknown) => void (stored = value) }
    history.push("/", null)
    const first = new Workspace({ createId: () => "ws" })
    const before = bindWorkspaceToHistory(first, history, { now: () => clock++, memory })
    first.open(chat("1"))
    first.open(chat("2"))
    history.go(-2)
    const saved = serializeWorkspace(first)
    before.dispose()

    // A link from outside loads the page again; what was ahead is gone.
    history.push("/c/5", null)
    const workspace = restoreWorkspace(saved)
    const binding = bindWorkspaceToHistory(workspace, history, { now: () => clock++, memory })
    const list = workspace.focusedPane.peek().entries.find(({ destination }) => destination.kind === "empty")!
    expect(binding.backTo(list.id)).toBe(true)
    expect([workspace.focusedDestination.peek(), history.current().path, history.index()]).toEqual([{ kind: "empty" }, "/", 1])
  })
})

describe("back over several entries at once", () => {
  const settings = (page?: "data" | "privacy"): Destination => (page ? { kind: "settings", page } : { kind: "settings" })

  test("takes the browser along, so its next Back goes on from there", () => {
    const { history, workspace, binding } = setup()
    workspace.open(chat("4"))
    workspace.open(chat("5"))
    const before = workspace.focusedPane.peek().entries.at(-1)!.id
    workspace.open(settings())
    workspace.open(settings("data"))
    expect(binding.backTo(before)).toBe(true)
    expect(workspace.focusedDestination.peek()).toEqual(chat("5"))
    expect(history.current().path).toBe("/c/5")
    history.go(-1)
    expect(workspace.focusedDestination.peek()).toEqual(chat("4"))
  })

  test("moves the pane alone when another pane's entry is between", () => {
    const { history, workspace, binding } = setup()
    workspace.open(chat("5"))
    const [first] = workspace.panes.peek()
    const before = first!.entries.at(-1)!.id
    workspace.open(chat("6"), { intent: "otherPane" })
    workspace.focus(first!.id)
    workspace.open(settings())
    workspace.openInPane(paneId(workspace, right), chat("7"), { focus: true })
    workspace.focus(first!.id)
    workspace.open(settings("data"))
    expect(binding.backTo(before)).toBe(true)
    expect(shown(workspace)).toEqual([chat("5"), chat("7")])
    expect(history.current().path).toBe("/c/5")
  })
})
