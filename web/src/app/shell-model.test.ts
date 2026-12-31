import { chatId as toChatId, messageId as toMessageId, type UserID } from "@inline/ids"
import { manualTime, signal } from "@inline/reactive"
import { createManualClock, ToastQueue } from "@inline/ui"
import { navigationCommandIds, opensInWindow, type Destination } from "@inline/view"
import { AccountSession } from "@inline/view/features"
import type { MediaViewerChunk } from "../features/chat/media-viewer-chunk"
import type { MediaViewerChunkSource, OpenMediaRequest } from "../features/chat/media-viewer-host"
import { describe, expect, it, vi } from "vitest"
import { layoutStorageKey, type ShellHooks } from "./runtime"
import type { QuickSearchWiring } from "../features/quick-search/wiring"
import { SIDEBAR_PANE, ShellModel } from "./shell-model"
import { coreHarness, memoryStorage, microtasks } from "./test-fixtures"

const setup = (stored?: string, options: { threadsInSidePane?: () => boolean } = {}) => {
  const time = manualTime()
  const harness = coreHarness(time)
  const userId = "7" as UserID
  const session = new AccountSession({ userId, token: "t", connect: () => harness.connection, clock: time })
  const storage = memoryStorage()
  if (stored !== undefined) storage.setItem(layoutStorageKey(userId), stored)
  let shellHooks: ShellHooks | undefined
  const runtime = {
    storage,
    attachShell: (hooks: ShellHooks) => {
      shellHooks = hooks
      return () => void (shellHooks = undefined)
    },
  }
  const frames: (() => void)[] = []
  const shell = new ShellModel({
    runtime,
    session,
    toasts: new ToastQueue({ clock: createManualClock() }),
    nextFrame: (fn) => void frames.push(fn),
    ...options,
  })
  return { session, storage, shell, userId, hooks: () => shellHooks, frames, core: harness.core, time }
}

const composer = (calls: string[], name: string) => ({
  focus: () => {
    calls.push(name)
    return true
  },
  focused: signal(false),
})

describe("Reply in Thread in a message's menu", () => {
  it.each([false, true])("opens the thread where the setting says: beside the chat is %s", (beside) => {
    const { session, shell } = setup(undefined, { threadsInSidePane: () => beside })
    const parent = { kind: "chat", chatId: toChatId("5") } as const
    session.workspace.open(parent)
    void session.actions.replyInThread({ chatId: "5", messageId: "1", rowId: "5:1", row: { replies: { chatId: "6" } } } as never)
    const shown = session.workspace.panes.peek().map(({ id }) => session.workspace.destination(id))
    const thread = { kind: "thread", parentChatId: "5", threadId: "6" }
    expect(shown).toEqual(beside ? [parent, thread] : [thread])
    shell.dispose()
  })

  it("opens it in place on a phone, which shows one pane: Back goes to the chat", () => {
    const { session, shell } = setup(undefined, { threadsInSidePane: () => true })
    shell.narrow.set(true)
    session.workspace.open({ kind: "chat", chatId: toChatId("5") })
    void session.actions.replyInThread({ chatId: "5", messageId: "1", rowId: "5:1", row: { replies: { chatId: "6" } } } as never)
    expect(session.workspace.panes.peek()).toHaveLength(1)
    shell.dispose()
  })
})

describe("ShellModel", () => {
  it("starts with the Mac sidebar width and keeps resizes and collapse per account", () => {
    const s = setup()
    expect(s.shell.split.size(SIDEBAR_PANE).peek()).toBe(240)
    s.shell.split.setSize(SIDEBAR_PANE, 300)
    s.shell.toggleSidebar()
    expect(s.shell.sidebarCollapsed.peek()).toBe(true)
    const stored = s.storage.getItem(layoutStorageKey(s.userId))
    expect(JSON.parse(stored!)).toEqual({ v: 1, split: { sizes: { sidebar: 300 }, collapsed: ["sidebar"] } })

    const again = setup(stored!)
    expect(again.shell.split.size(SIDEBAR_PANE).peek()).toBe(0)
    expect(again.shell.sidebarCollapsed.peek()).toBe(true)
    again.shell.toggleSidebar()
    expect(again.shell.split.size(SIDEBAR_PANE).peek()).toBe(300)
  })

  it("ignores an unreadable stored layout", () => {
    const s = setup("not json")
    expect(s.shell.split.size(SIDEBAR_PANE).peek()).toBe(240)
    const t = setup(JSON.stringify({ v: 99, split: { sizes: { sidebar: 10 } } }))
    expect(t.shell.split.size(SIDEBAR_PANE).peek()).toBe(240)
  })

  it("wires the session's commands to the shell: toggle sidebar, focus composer, quick search", () => {
    const s = setup()
    const calls: string[] = []
    s.shell.registerComposer(s.session.workspace.focusedPaneId.peek(), composer(calls, "composer"))
    s.session.registry.run(navigationCommandIds.toggleSidebar)
    expect(s.shell.sidebarCollapsed.peek()).toBe(true)
    s.session.registry.run(navigationCommandIds.focusComposer)
    expect(calls).toEqual(["composer"])
    s.session.registry.run(navigationCommandIds.quickSearch)
    expect(s.shell.toasts.toasts.peek().map((toast) => toast.id)).toEqual(["quick-search"])
  })

  it("focuses the focused pane's composer for type to focus and restore, and only that pane's", () => {
    const s = setup()
    const calls: string[] = []
    const first = s.session.workspace.focusedPaneId.peek()
    const unregister = s.shell.registerComposer(first, composer(calls, "first"))
    s.shell.registerComposer("other-pane", composer(calls, "other"))
    s.hooks()?.typeToFocus()
    s.hooks()?.restoreFocus()
    expect(calls).toEqual(["first", "first"])
    unregister()
    s.shell.registerTimeline(first, () => {
      calls.push("timeline")
      return true
    })
    s.hooks()?.restoreFocus()
    expect(calls).toEqual(["first", "first", "timeline"])
  })

  it("focus goes to a pane without a composer or message list (Settings), not to a chat in the sidebar", () => {
    const s = setup()
    const pane = s.session.workspace.focusedPaneId.peek()
    const calls: string[] = []
    const unregister = s.shell.registerPane(pane, () => {
      calls.push("pane")
      return true
    })
    // Nothing is open: the list of chats is where to go on, and the pane only while that is hidden.
    s.hooks()?.restoreFocus()
    expect(calls).toEqual([])
    s.shell.toggleSidebar()
    s.hooks()?.restoreFocus()
    expect(calls.splice(0)).toEqual(["pane"])
    s.shell.toggleSidebar()
    s.session.workspace.open({ kind: "settings" })
    s.hooks()?.restoreFocus()
    expect(calls).toEqual(["pane"])
    unregister()
    s.hooks()?.restoreFocus()
    expect(calls).toEqual(["pane"])
  })

  it("focuses the sidebar without a ring when a press is what lost the focus", () => {
    const s = setup()
    const calls: (boolean | undefined)[] = []
    s.shell.sidebarHandle.bind({ focus: (quiet) => (calls.push(quiet), true), revealSelected: () => false, snapshot: () => undefined as never })
    s.hooks()?.restoreFocus(true)
    s.hooks()?.restoreFocus(false)
    s.shell.focusSidebar()
    expect(calls).toEqual([true, false, undefined])
  })

  it("shows a collapsed sidebar before focusing it", () => {
    const s = setup()
    s.shell.toggleSidebar()
    expect(s.shell.focusSidebar()).toBe(true)
    expect(s.shell.sidebarCollapsed.peek()).toBe(false)
    expect(s.frames).toHaveLength(1)
  })

  it("on a phone, Focus Sidebar shows the list and leaves the wide layout's collapse alone", () => {
    const s = setup()
    s.shell.toggleSidebar()
    s.shell.narrow.set(true)
    s.session.workspace.open({ kind: "chat", chatId: toChatId("5") })
    expect(s.shell.narrowShowsList.peek()).toBe(false)
    let focused = 0
    s.shell.sidebarHandle.bind({ focus: () => (focused++, true), revealSelected: () => false, snapshot: () => undefined as never })
    s.session.registry.run(navigationCommandIds.focusSidebar)
    expect(s.shell.narrowShowsList.peek()).toBe(true)
    for (const frame of s.frames.splice(0)) frame()
    expect(focused).toBe(1)
    expect(s.shell.split.isCollapsed(SIDEBAR_PANE).peek()).toBe(true)
  })

  it("a click on the open chat's row focuses its composer at once; one on another chat waits for that chat's", async () => {
    const s = setup()
    const calls: string[] = []
    const pane = s.session.workspace.focusedPaneId.peek()
    const click = (id: string) => {
      s.session.workspace.open({ kind: "chat", chatId: toChatId(id) })
      s.shell.openedFromSidebar({ via: "pointer", intent: "here" })
    }
    s.session.workspace.open({ kind: "chat", chatId: toChatId("5") })
    const unregister = s.shell.registerComposer(pane, composer(calls, "five"))
    click("5")
    await microtasks()
    expect(calls).toEqual(["five"])
    // The pane still has chat 5's composer until it renders chat 6.
    click("6")
    await microtasks()
    expect(calls).toEqual(["five"])
    unregister()
    s.shell.registerComposer(pane, composer(calls, "six"))
    await microtasks()
    expect(calls).toEqual(["five", "six"])
    expect((["here", "otherPane", "newPane", "newTab", "newWindow"] as const).filter(opensInWindow)).toEqual(["here", "otherPane", "newPane"])
  })

  const quickSearchShell = (load: () => Promise<(session: AccountSession) => QuickSearchWiring>, document?: Document, mediaViewerChunk?: MediaViewerChunkSource) => {
    const time = manualTime()
    const harness = coreHarness(time)
    const session = new AccountSession({ userId: "7" as UserID, token: "t", connect: () => harness.connection, clock: time })
    const frames: (() => void)[] = []
    let shellHooks: ShellHooks | undefined
    const shell = new ShellModel({
      runtime: { storage: memoryStorage(), attachShell: (hooks) => ((shellHooks = hooks), () => {}) },
      session,
      toasts: new ToastQueue({ clock: createManualClock() }),
      nextFrame: (fn) => void frames.push(fn),
      quickSearch: load,
      ...(document ? { document } : {}),
      ...(mediaViewerChunk ? { mediaViewerChunk } : {}),
    })
    return { session, shell, frames, hooks: () => shellHooks }
  }

  it("loads Quick Search on the first Mod+K, opens it on the next frame, and disposes it with the shell", async () => {
    const calls: string[] = []
    const wiring = { open: () => void calls.push("open"), dispose: () => void calls.push("dispose") }
    let loads = 0
    const s = quickSearchShell(async () => {
      loads += 1
      return () => wiring as unknown as QuickSearchWiring
    })
    expect(s.shell.quickSearch.peek()).toBeUndefined()
    s.session.registry.run(navigationCommandIds.quickSearch)
    await microtasks()
    // Wired (the palette mounts), opened only once the frame after that commit runs.
    expect(s.shell.quickSearch.peek()).toBe(wiring)
    expect(calls).toEqual([])
    for (const frame of s.frames.splice(0)) frame()
    expect(calls).toEqual(["open"])
    // Loaded now: the next Mod+K opens at once, without another load.
    s.session.registry.run(navigationCommandIds.quickSearch)
    expect(calls).toEqual(["open", "open"])
    expect(loads).toBe(1)
    expect(s.shell.toasts.toasts.peek()).toEqual([])
    s.shell.dispose()
    expect(calls).toEqual(["open", "open", "dispose"])
  })

  it("searches for what was typed while Quick Search loaded, and does not open once cancelled", async () => {
    const calls: string[] = []
    const wiring = {
      open: () => void calls.push("open"),
      dispose: () => {},
      model: { setQuery: (text: string) => void calls.push(`query ${text}`) },
    }
    const loads: (() => void)[] = []
    const view = new EventTarget()
    const document = Object.assign(new EventTarget(), { defaultView: view, querySelector: () => null, activeElement: null })
    const s = quickSearchShell(
      () => new Promise((resolve) => loads.push(() => resolve(() => wiring as unknown as QuickSearchWiring))),
      document as unknown as Document,
    )
    const press = (key: string) => {
      const event = Object.assign(new Event("keydown", { cancelable: true }), { key, ctrlKey: false, metaKey: false, altKey: false })
      view.dispatchEvent(event)
      return event.defaultPrevented
    }
    s.session.registry.run(navigationCommandIds.quickSearch)
    expect([press("r"), press("o")]).toEqual([true, true])
    // Escape: the late palette stays closed, and typing goes where focus is.
    expect(press("Escape")).toBe(true)
    expect(press("x")).toBe(false)

    s.session.registry.run(navigationCommandIds.quickSearch)
    press("r")
    loads[0]!()
    await microtasks()
    // Until the palette is there, keys are still held.
    expect(press("o")).toBe(true)
    s.session.registry.run(navigationCommandIds.quickSearch)
    expect(calls).toEqual([])
    for (const frame of s.frames.splice(0)) frame()
    expect(calls).toEqual(["open", "query ro"])
    expect(press("x")).toBe(false)
  })

  it("a preload wires Quick Search without opening it", async () => {
    const calls: string[] = []
    const wiring = { open: () => void calls.push("open"), dispose: () => void calls.push("dispose") }
    const s = quickSearchShell(async () => () => wiring as unknown as QuickSearchWiring)
    await s.shell.loadQuickSearch()
    expect(s.shell.quickSearch.peek()).toBe(wiring)
    expect(calls).toEqual([])
    s.session.registry.run(navigationCommandIds.quickSearch)
    expect(calls).toEqual(["open"])
  })

  it("says so when Quick Search fails to load, and loads again on the next try", async () => {
    let fail = true
    const wiring = { open: () => {}, dispose: () => {} }
    const s = quickSearchShell(async () => {
      if (fail) throw new Error("offline")
      return () => wiring as unknown as QuickSearchWiring
    })
    s.session.registry.run(navigationCommandIds.quickSearch)
    await microtasks()
    expect(s.shell.toasts.toasts.peek().map((toast) => toast.title)).toEqual(["Quick search couldn't load"])
    fail = false
    s.session.registry.run(navigationCommandIds.quickSearch)
    await microtasks()
    expect(s.shell.quickSearch.peek()).toBe(wiring)
  })

  it("does not wire Quick Search after the shell is disposed", async () => {
    let resolve: ((wire: (session: AccountSession) => QuickSearchWiring) => void) | undefined
    const s = quickSearchShell(() => new Promise((done) => (resolve = done)))
    s.session.registry.run(navigationCommandIds.quickSearch)
    s.shell.dispose()
    let wired = false
    resolve?.(() => {
      wired = true
      return { open: () => {}, dispose: () => {} } as unknown as QuickSearchWiring
    })
    await microtasks()
    expect(wired).toBe(false)
    expect(s.shell.quickSearch.peek()).toBeUndefined()
  })

  it("on a phone, opening what is already open shows it, whoever asks", () => {
    const s = setup()
    const { workspace, registry } = s.session
    s.shell.narrow.set(true)
    const message = { kind: "message", chatId: toChatId("5"), messageId: toMessageId("9") } as const
    const entryPoints: [string, () => void][] = [
      ["the New Thread command", () => void registry.run(navigationCommandIds.newThread)],
      ["the Create a Space command", () => void registry.run(navigationCommandIds.createSpace)],
      ["a search result or a notification", () => void workspace.open(message)],
      ["a pane's own link", () => void workspace.openInPane(workspace.focusedPaneId.peek(), message)],
    ]
    for (const [name, open] of entryPoints) {
      open()
      expect(s.shell.narrowShowsList.peek(), name).toBe(false)
      s.session.registry.run(navigationCommandIds.focusSidebar)
      expect(s.shell.narrowShowsList.peek(), name).toBe(true)
      open()
      expect(s.shell.narrowShowsList.peek(), `${name}, again`).toBe(false)
    }
  })

  it("knows when a list in the sidebar's color fills a phone's window: the chats, or the pages of Settings", () => {
    const s = setup()
    const { workspace } = s.session
    expect(s.shell.sidebarOnly.peek()).toBe(false)
    s.shell.narrow.set(true)
    expect(s.shell.sidebarOnly.peek()).toBe(true)
    workspace.open({ kind: "settings" })
    expect(s.shell.sidebarOnly.peek()).toBe(true)
    workspace.open({ kind: "settings", page: "privacy" })
    expect(s.shell.sidebarOnly.peek()).toBe(false)
    workspace.open({ kind: "chat", chatId: toChatId("5") })
    expect(s.shell.sidebarOnly.peek()).toBe(false)
    s.shell.dispose()
  })

  it("has nothing to show instead of the list while nothing is open, on a phone", () => {
    const s = setup()
    s.shell.narrow.set(true)
    s.shell.toggleSidebar()
    expect(s.shell.narrowShowsList.peek()).toBe(true)
  })

  it("goes to the list, search or place an address names, and opens nothing in the pane", async () => {
    const searches: string[] = []
    const s = quickSearchShell(async () => () =>
      ({ open: () => {}, dispose: () => {}, model: { setQuery: (text: string) => searches.push(text) } }) as unknown as QuickSearchWiring)
    const { workspace, sidebar } = s.session
    const shown = () => workspace.focusedDestination.peek()
    workspace.open({ kind: "archived" })
    expect(sidebar.mode.peek()).toBe("archived")
    expect(shown()).toEqual({ kind: "empty" })
    workspace.open({ kind: "allChats" })
    expect(sidebar.mode.peek()).toBe("all")
    expect(shown()).toEqual({ kind: "empty" })
    workspace.open({ kind: "search", query: "launch" })
    expect(shown()).toEqual({ kind: "empty" })
    await microtasks()
    for (const frame of s.frames.splice(0)) frame()
    expect(searches).toEqual(["launch"])
    // Already signed in: on to where signing in was to lead.
    workspace.open({ kind: "signIn", next: { kind: "settings" } })
    expect(shown()).toEqual({ kind: "settings" })
    workspace.open({ kind: "signIn" })
    expect(shown()).toEqual({ kind: "empty" })
  })

  it("goes to an address opened from outside, and a list or a search leaves the chat that is open", async () => {
    const searches: string[] = []
    const s = quickSearchShell(async () => () =>
      ({ open: () => {}, close: () => void searches.push("closed"), dispose: () => {}, model: { setQuery: (text: string) => searches.push(text) } }) as unknown as QuickSearchWiring)
    const { workspace, sidebar } = s.session
    const chat = { kind: "chat", chatId: toChatId("5") } as const
    const open = (destination: Destination) => s.hooks()!.openAddress!(destination)
    open(chat)
    expect(workspace.focusedDestination.peek()).toEqual(chat)
    s.shell.narrow.set(true)
    open({ kind: "search", query: "launch" })
    await microtasks()
    for (const frame of s.frames.splice(0)) frame()
    expect(searches).toEqual(["launch"])
    expect(s.shell.narrowShowsList.peek()).toBe(false)
    open({ kind: "archived" })
    expect(sidebar.mode.peek()).toBe("archived")
    expect(searches).toEqual(["launch", "closed"])
    // On a phone the list is a place of its own.
    expect(s.shell.narrowShowsList.peek()).toBe(true)
    s.shell.narrow.set(false)
    open(chat)
    open({ kind: "archived" })
    expect(workspace.focusedDestination.peek()).toEqual(chat)
    open({ kind: "newThread" })
    expect(workspace.focusedDestination.peek()).toEqual({ kind: "newThread" })
    // Back goes to the chat.
    workspace.back()
    expect(workspace.focusedDestination.peek()).toEqual(chat)
  })

  it("closes the photo that is open when an address is opened from outside: it would cover it", async () => {
    const calls: string[] = []
    class Viewer {
      open = () => void calls.push("open")
      dispose = () => void calls.push("dispose")
    }
    const chunk = { viewerItems: () => ({ items: [{}], index: 0 }), MediaViewerModel: Viewer } as unknown as MediaViewerChunk
    const s = quickSearchShell(async () => () => ({ open: () => {}, dispose: () => {} }) as unknown as QuickSearchWiring, undefined, {
      value: signal<MediaViewerChunk | undefined>(chunk),
      load: async () => chunk,
    })
    for (const destination of [{ kind: "chat", chatId: toChatId("5") }, { kind: "search" }] as const) {
      await s.shell.mediaViewer!.open({ rows: () => [] } as unknown as OpenMediaRequest)
      expect(s.shell.mediaViewer!.viewer.peek()).toBeDefined()
      s.hooks()!.openAddress!(destination)
      expect(s.shell.mediaViewer!.viewer.peek()).toBeUndefined()
    }
    expect(calls).toEqual(["open", "dispose", "open", "dispose"])
  })

  it("detaches its hooks on dispose", () => {
    const s = setup()
    expect(s.hooks()).toBeDefined()
    s.shell.dispose()
    expect(s.hooks()).toBeUndefined()
    // The session's toggle no longer reaches the disposed shell.
    s.session.registry.run(navigationCommandIds.toggleSidebar)
    expect(s.shell.sidebarCollapsed.peek()).toBe(false)
  })
})

describe("a voice message that plays", () => {
  it("stops when the core signs the account out, and with the shell", async () => {
    const s = setup()
    const stop = vi.spyOn(s.shell.playback, "stop")
    s.core({ signingOut: true })
    s.time.frame()
    await microtasks()
    expect(s.shell.surface.peek().kind).toBe("screen")
    expect(stop).toHaveBeenCalledTimes(1)
    s.shell.dispose()
    expect(stop).toHaveBeenCalledTimes(2)
  })
})
