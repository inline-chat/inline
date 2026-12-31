import { describe, expect, it } from "vitest"
import { rowKey, type RowKey } from "@inline/core-protocol"
import type { UserID } from "@inline/ids"
import { navigationCommandIds } from "../commands/navigation"
import { serializeWorkspace } from "../workspace/persistence"
import { Workspace } from "../workspace/workspace"
import { AccountSession, sidebarClosedStorageKey, sidebarSortStorageKey, sidebarSpaceStorageKey, workspaceStorageKey, type AccountSessionOptions } from "./account-session"
import { chatRow, cid, coreResource, dialogRow, harness, keys, mid, uid, upserts, userRow } from "./test-support"

const memoryStorage = () => {
  const data = new Map<string, string>()
  return {
    data,
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
    removeItem: (key: string) => void data.delete(key),
  }
}

const setup = (extra: Partial<AccountSessionOptions> = {}) => {
  const h = harness()
  const connected: UserID[] = []
  const storage = memoryStorage()
  const session = new AccountSession({
    userId: uid(1),
    token: "secret",
    clock: h.time,
    storage,
    residentChats: 1,
    newClientKey: () => "55",
    connect: (userId) => {
      connected.push(userId)
      return h.connection()
    },
    ...extra,
  })
  const coreSub = h.sub((query) => query.kind === "core")
  const inboxSub = h.sub((query) => query.kind === "sidebar" && query.mode === "inbox")
  const allSub = h.sub((query) => query.kind === "sidebar" && query.mode === "all")
  return { ...h, session, connected, storage, coreSub, inboxSub, allSub }
}

describe("AccountSession", () => {
  it("connects for the user, starts the session and subscribes", () => {
    const s = setup()
    expect(s.connected).toEqual([uid(1)])
    expect(s.endpoint.posted[0]).toEqual({ kind: "session", action: "start", session: { userId: uid(1), token: "secret" } })
    expect(s.openSubs()).toEqual([
      { kind: "core" },
      { kind: "me" },
      { kind: "sidebar", mode: "inbox" },
      { kind: "sidebar", mode: "all" },
    ])
  })

  it("derives the user-facing status from the core resource with the reconnect delay", async () => {
    const s = setup()
    expect(s.session.status.peek()).toBe("starting")
    s.endpoint.patch({ resources: [{ sub: s.coreSub, value: coreResource({ connection: "connecting", firstLoad: "loading" }) }] })
    await s.flush()
    // The first start on a device: shown at once.
    expect(s.session.status.peek()).toBe("connecting")
    s.endpoint.patch({ resources: [{ sub: s.coreSub, value: coreResource() }] })
    await s.flush()
    expect(s.session.status.peek()).toBe("ready")
    s.endpoint.patch({ resources: [{ sub: s.coreSub, value: coreResource({ connection: "waitingForNetwork" }) }] })
    await s.flush()
    expect(s.session.status.peek()).toBe("ready")
    s.time.advance(1000)
    expect(s.session.status.peek()).toBe("waitingForNetwork")
    expect(s.session.connection.peek()).toBe("waitingForNetwork")
    s.endpoint.patch({ resources: [{ sub: s.coreSub, value: coreResource({ storage: "memory" }) }] })
    await s.flush()
    expect(s.session.status.peek()).toBe("storageNotKept")
    expect(s.session.revoked.peek()).toBe(false)
    s.endpoint.patch({
      resources: [{ sub: s.coreSub, value: coreResource({ phase: "signedOut", connection: "sessionRevoked" }) }],
    })
    await s.flush()
    expect(s.session.revoked.peek()).toBe(true)
  })

  it("exposes the signed-in user from the me query", async () => {
    const s = setup()
    const meSub = s.sub((query) => query.kind === "me")
    const me = userRow(1, "Mo")
    s.endpoint.patch({ rows: upserts(me), lists: [{ sub: meSub, op: "replace", keys: keys(me) }] })
    await s.flush()
    expect(s.session.me.peek()).toEqual(me)
  })

  it("restores the workspace saved for this account and saves navigation", () => {
    const storage = memoryStorage()
    const saved = new Workspace({ createId: () => "w", initial: { kind: "chat", chatId: cid(3) } })
    storage.setItem(workspaceStorageKey(uid(1)), serializeWorkspace(saved))
    storage.setItem(workspaceStorageKey(uid(2)), serializeWorkspace(new Workspace({ initial: { kind: "settings" } })))
    const s = setup({ storage })
    expect(s.session.workspace.focusedDestination.peek()).toEqual({ kind: "chat", chatId: cid(3) })
    s.session.workspace.open({ kind: "chat", chatId: cid(4) })
    expect(storage.getItem(workspaceStorageKey(uid(1)))).toContain("/c/4")
  })

  it("keeps the space the sidebar shows across starts, and starts new threads in it", () => {
    const storage = memoryStorage()
    const key = sidebarSpaceStorageKey(uid(1))
    const first = setup({ storage })
    first.session.registry.run(navigationCommandIds.newThread)
    expect(first.session.workspace.focusedDestination.peek()).toEqual({ kind: "newThread" })
    first.session.sidebar.setSpace("9" as never)
    first.session.dispose()
    const s = setup({ storage })
    expect(s.session.sidebar.space.peek()).toBe("9")
    expect(s.openSubs()).toContainEqual({ kind: "sidebar", mode: "inbox", spaceId: "9" })
    s.session.registry.run(navigationCommandIds.newThread)
    expect(s.session.workspace.focusedDestination.peek()).toEqual({ kind: "newThread", spaceId: "9" })
    s.session.sidebar.setSpace(undefined)
    expect(storage.getItem(key)).toBeNull()
    s.session.sidebar.setSpace("9" as never)
    s.session.end({ erase: true })
    expect(storage.getItem(key)).toBeNull()
  })

  it("keeps what the open chats are ordered by across starts, from the first list on", () => {
    const storage = memoryStorage()
    const key = sidebarSortStorageKey(uid(1))
    const first = setup({ storage })
    expect(storage.getItem(key)).toBeNull()
    first.session.sidebar.setSort("activity")
    first.session.dispose()
    const s = setup({ storage })
    expect(s.openSubs()).toContainEqual({ kind: "sidebar", mode: "inbox", sort: "activity" })
    expect(s.openSubs()).not.toContainEqual({ kind: "sidebar", mode: "inbox" })
    s.session.sidebar.setSort("opened")
    expect(storage.getItem(key)).toBeNull()
  })

  it("keeps what is closed in the sidebar across starts, until the account's data is erased", async () => {
    const storage = memoryStorage()
    const key = sidebarClosedStorageKey(uid(1))
    const folder = "folder:9" as RowKey
    const show = async (s: ReturnType<typeof setup>) => {
      const chat = dialogRow(2, { folderId: "9" })
      s.endpoint.patch({
        rows: upserts({ kind: "folder", id: "9", title: "Team", order: "a" }, chat, chatRow(2)),
        lists: [{ sub: s.inboxSub, op: "replace", keys: [folder, ...keys(chat)] }],
        resources: [{ sub: s.inboxSub, value: { kind: "sidebar", parents: { [keys(chat)[0]!]: folder } } }],
      })
      await s.flush()
      return s.session.sidebar
    }
    const first = setup({ storage })
    expect((await show(first)).node(folder).peek()?.expanded).toBe(true)
    first.session.sidebar.setExpanded(folder, false)
    first.session.dispose()
    const s = setup({ storage })
    expect((await show(s)).node(folder).peek()?.expanded).toBe(false)
    s.session.sidebar.setExpanded(folder, true)
    expect(storage.getItem(key)).toBeNull()
    s.session.sidebar.setExpanded(folder, false)
    s.session.end({ erase: true })
    expect(storage.getItem(key)).toBeNull()
  })

  it("keeps what another tab closed in the sidebar meanwhile", () => {
    const storage = memoryStorage()
    const kept = () => storage.getItem(sidebarClosedStorageKey(uid(1)))
    const [one, two] = [setup({ storage }), setup({ storage })]
    one.session.sidebar.setExpanded("folder:9" as RowKey, false)
    two.session.sidebar.setExpanded("dialog:4" as RowKey, false)
    expect(kept()).toBe("folder:9 dialog:4")
    one.session.sidebar.setExpanded("folder:9" as RowKey, true)
    expect(kept()).toBe("dialog:4")
  })

  it("says a chat elsewhere is waiting only for prominent unread outside the sidebar's space", async () => {
    const s = setup()
    const inside = dialogRow(1, { unreadCount: 1, followMode: "following", spaceId: "9" as never })
    const muted = dialogRow(2, { unreadCount: 1 })
    const show = async (...rows: ReturnType<typeof dialogRow>[]) => {
      s.endpoint.patch({ rows: upserts(...rows, chatRow(1), chatRow(2)), lists: [{ sub: s.allSub, op: "replace", keys: keys(...rows) }] })
      await s.flush()
    }
    await show(inside, muted)
    expect(s.session.unreadElsewhere.peek()).toBe(false)
    s.session.sidebar.setSpace("9" as never)
    expect(s.session.unreadElsewhere.peek()).toBe(false)
    await show(inside, { ...muted, followMode: "following" })
    expect(s.session.unreadElsewhere.peek()).toBe(true)
  })

  it("registers the navigation commands and wires next and previous chat to the sidebar", async () => {
    const s = setup()
    const d1 = dialogRow(1)
    const d2 = dialogRow(2)
    s.endpoint.patch({
      rows: upserts(d1, d2, chatRow(1), chatRow(2)),
      lists: [{ sub: s.inboxSub, op: "replace", keys: keys(d1, d2) }],
    })
    await s.flush()
    expect(s.session.registry.run(navigationCommandIds.nextChat)).toBe(true)
    expect(s.session.workspace.focusedDestination.peek()).toEqual({ kind: "chat", chatId: cid(1) })
    s.session.registry.run(navigationCommandIds.nextChat)
    expect(s.session.workspace.focusedDestination.peek()).toEqual({ kind: "chat", chatId: cid(2) })
    s.session.registry.run(navigationCommandIds.back)
    expect(s.session.workspace.focusedDestination.peek()).toEqual({ kind: "chat", chatId: cid(1) })

    const calls: string[] = []
    const detach = s.session.attachView({
      focusRegion: (region) => calls.push(`focus:${region}`),
      openQuickSearch: () => calls.push("search"),
      toggleSidebar: () => calls.push("sidebar"),
    })
    s.session.registry.run(navigationCommandIds.quickSearch)
    s.session.registry.run(navigationCommandIds.focusSidebar)
    detach()
    s.session.registry.run(navigationCommandIds.toggleSidebar)
    expect(calls).toEqual(["search", "focus:sidebar"])
  })

  it("counts the badge over every non-archived chat and gives chats their dialog", async () => {
    const s = setup()
    const dm = dialogRow(1, { peerUserId: uid(9), unreadCount: 3, open: false, readMaxId: mid(4) })
    s.endpoint.patch({
      rows: upserts(dm, chatRow(1, { peerUserId: uid(9) })),
      lists: [
        { sub: s.inboxSub, op: "replace", keys: [] },
        { sub: s.allSub, op: "replace", keys: keys(dm) },
      ],
    })
    await s.flush()
    // Not open, so not in the inbox, but still counted.
    expect(s.session.sidebar.items.peek()).toEqual([])
    expect(s.session.badgeCount.peek()).toBe(1)
    expect(s.session.hasNoChats.peek()).toBe(false)
    const lease = s.session.openChat(cid(1))
    expect(lease.model.readState.peek()).toEqual({ unreadCount: 3, readMaxId: mid(4) })
    lease.release()
  })

  it("keeps chats shown in a pane resident and releases others past the capacity", () => {
    const s = setup()
    s.session.workspace.open({ kind: "chat", chatId: cid(1) })
    s.session.openChat(cid(1)).release()
    s.session.openChat(cid(2)).release()
    s.session.openChat(cid(3)).release()
    expect(s.session.chats.resident.peek()).toEqual([cid(1), cid(3)])
    // The pane moves on: chat 1 is now the one recent chat kept beside it.
    s.session.workspace.open({ kind: "chat", chatId: cid(3) })
    expect(s.session.chats.resident.peek()).toEqual([cid(1), cid(3)])
    s.session.openChat(cid(4)).release()
    expect(s.session.chats.resident.peek()).toEqual([cid(3), cid(4)])
  })

  it("leaves nothing subscribed and closes the connection when ended", () => {
    const s = setup()
    s.session.openChat(cid(1))
    s.session.end({ erase: true })
    expect(s.endpoint.commands("session").at(-1)).toEqual({ kind: "session", action: "signOut" })
    expect(s.openSubs()).toEqual([])
    expect(s.endpoint.closed()).toBe(true)
    expect(s.session.registry.get(navigationCommandIds.nextChat)).toBeUndefined()
    expect(s.storage.data.has(workspaceStorageKey(uid(1)))).toBe(false)
    // Idempotent.
    s.session.dispose()
  })

  describe("signing out", () => {
    const running = async (s: ReturnType<typeof setup>) => {
      s.endpoint.patch({ resources: [{ sub: s.coreSub, value: coreResource() }] })
      await s.flush()
    }

    it("keeps the connection open until the core reports the replica erased", async () => {
      const s = setup()
      await running(s)
      const coreSub = s.coreSub
      const ended = s.session.end({ erase: true })
      expect(s.endpoint.commands("session").at(-1)).toEqual({ kind: "session", action: "signOut" })
      expect(s.session.disposed).toBe(true)
      // Everything but the core resource is released at once; the endpoint stays open.
      expect(s.openSubs()).toEqual([{ kind: "core" }])
      expect(s.endpoint.closed()).toBe(false)
      // A change that is not the end (the core telling the server first).
      s.endpoint.patch({ resources: [{ sub: coreSub, value: coreResource({ signingOut: true }) }] })
      await s.flush()
      expect(s.endpoint.closed()).toBe(false)

      s.endpoint.patch({
        resources: [{ sub: coreSub, value: coreResource({ phase: "signedOut", connection: "idle", erased: "complete" }) }],
      })
      await s.flush()
      await expect(ended).resolves.toBe("erased")
      expect(s.session.signOutOutcome).toBe("erased")
      expect(s.openSubs()).toEqual([])
      expect(s.endpoint.closed()).toBe(true)
      expect(s.time.pendingTimers()).toBe(0)
    })

    it("reports a failed erase", async () => {
      const s = setup()
      await running(s)
      const coreSub = s.coreSub
      const ended = s.session.end({ erase: true })
      s.endpoint.patch({
        resources: [{ sub: coreSub, value: coreResource({ phase: "signedOut", connection: "idle", erased: "failed" }) }],
      })
      await s.flush()
      await expect(ended).resolves.toBe("eraseFailed")
      expect(s.endpoint.closed()).toBe(true)
    })

    it("closes at the bound when the core does not answer, and records it", async () => {
      const s = setup({ signOutWaitMs: 5_000 })
      await running(s)
      const ended = s.session.end({ erase: true })
      s.time.advance(4_999)
      expect(s.endpoint.closed()).toBe(false)
      s.time.advance(1)
      await expect(ended).resolves.toBe("timedOut")
      expect(s.session.signOutOutcome).toBe("timedOut")
      expect(s.endpoint.closed()).toBe(true)
      expect(s.openSubs()).toEqual([])
    })

    it("does not wait after a revocation: the core erased before reporting it", async () => {
      const s = setup()
      await running(s)
      s.endpoint.patch({
        resources: [
          { sub: s.coreSub, value: coreResource({ phase: "signedOut", connection: "sessionRevoked", erased: "complete" }) },
        ],
      })
      await s.flush()
      await expect(s.session.end({ erase: true })).resolves.toBe("erased")
      expect(s.endpoint.closed()).toBe(true)
    })

    it("does not wait for a core that never reported a running session", async () => {
      const s = setup()
      await expect(s.session.end({ erase: true })).resolves.toBe("notRunning")
      expect(s.endpoint.closed()).toBe(true)
    })

    it("closes at once when disposed while waiting, and a repeated end returns the same result", async () => {
      const s = setup()
      await running(s)
      const ended = s.session.end({ erase: true })
      expect(s.session.end({ erase: true })).toBe(ended)
      s.session.dispose()
      await expect(ended).resolves.toBe("interrupted")
      expect(s.endpoint.closed()).toBe(true)
    })
  })

  describe("deleting or leaving a chat", () => {
    /** Two panes on chat 3 (its messages, its info) and one on chat 4; the chat is on the device. */
    const open = async () => {
      const s = setup()
      const { workspace } = s.session
      workspace.open({ kind: "chat", chatId: cid(3) })
      workspace.open({ kind: "chatInfo", chatId: cid(3) }, { intent: "newPane" })
      workspace.open({ kind: "chat", chatId: cid(4) }, { intent: "newPane" })
      const sub = s.client.subscribe({ kind: "chat", chatId: cid(3) })
      const row = chatRow(3)
      s.endpoint.patch({ rows: upserts(row), lists: [{ sub: sub.sub, op: "replace", keys: keys(row) }] })
      await s.flush()
      const shown = () => workspace.panes.peek().map((pane) => pane.entries[pane.index]?.destination.kind)
      expect(shown()).toEqual(["chat", "chatInfo", "chat"])
      return { ...s, shown, row, sub }
    }
    const sent = (s: Awaited<ReturnType<typeof open>>) => {
      const command = s.endpoint.posted.findLast((posted) => posted.kind === "intent")
      if (command?.kind !== "intent") throw new Error("nothing sent")
      return command
    }

    it("closes its panes as soon as it is gone from the device, before the answer", async () => {
      const s = await open()
      const handle = s.session.exitChat(cid(3), "delete")
      expect(sent(s).intent).toEqual({ kind: "deleteChat", chatId: cid(3) })
      s.endpoint.patch({ settled: [{ tx: handle.tx, status: "accepted" }] })
      await s.flush()
      expect(s.shown()).toEqual(["chat", "chatInfo", "chat"])
      s.endpoint.patch({
        rows: [{ op: "remove", kind: "chat", id: s.row.id }],
        lists: [{ sub: s.sub.sub, op: "replace", keys: [] }],
      })
      await s.flush()
      expect(s.shown()).toEqual(["empty", "empty", "chat"])
    })

    it("lets go of a reply and an edit left in it earlier, and of no other chat's", async () => {
      const s = await open()
      s.session.drafts.leftReplies.set(cid(3), mid(1)).set(cid(1), mid(2))
      s.session.drafts.unfinishedEdits.set(cid(3), { messageId: mid(1), text: "one, and", entities: [] })
      s.session.exitChat(cid(3), "delete")
      s.endpoint.patch({ rows: [{ op: "remove", kind: "chat", id: s.row.id }] })
      await s.flush()
      expect([...s.session.drafts.leftReplies.keys(), ...s.session.drafts.unfinishedEdits.keys()]).toEqual([cid(1)])
    })

    it("closes them with the answer when nothing was heard before", async () => {
      const s = await open()
      const handle = s.session.exitChat(cid(3), "leave")
      expect(sent(s).intent).toEqual({ kind: "removeChatParticipant", chatId: cid(3), userId: uid(1) })
      s.endpoint.patch({ settled: [{ tx: handle.tx, status: "confirmed" }] })
      await s.flush()
      await s.flush()
      expect(s.shown()).toEqual(["empty", "empty", "chat"])
    })

    it("leaves them when the server refuses, also when the chat goes for another reason later", async () => {
      const s = await open()
      const handle = s.session.exitChat(cid(3), "leave")
      s.endpoint.patch({ settled: [{ tx: handle.tx, status: "rejected", reason: "server" }] })
      await s.flush()
      await s.flush()
      expect((await handle.outcome).status).toBe("rejected")
      s.endpoint.patch({ rows: [{ op: "remove", kind: "chat", id: s.row.id }] })
      await s.flush()
      expect(s.shown()).toEqual(["chat", "chatInfo", "chat"])
    })
  })

  it("sends from a chat model through the session's client", () => {
    const s = setup()
    const lease = s.session.openChat(cid(1))
    const handle = lease.model.send("hi", [], undefined)
    expect(handle.rowKey).toBe(rowKey("message", `${cid(1)}:r55`))
    expect(lease.model.row(handle.rowKey).peek()?.fromId).toBe(uid(1))
    lease.release()
  })
})
