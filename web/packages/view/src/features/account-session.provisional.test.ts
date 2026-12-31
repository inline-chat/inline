import { describe, expect, it } from "vitest"
import { memberRowId, receivedMessageRowId, rowKeyOf, type MemberRow, type MessageRow, type ResourceValue, type Row } from "@inline/core-protocol"
import { spaceId } from "@inline/ids"
import { effect, type ClientSnapshotData } from "@inline/reactive"
import { AccountSession, relatedRowKeys } from "./account-session"
import type { SidebarItem } from "./sidebar-model"
import {
  chatRow,
  cid,
  coreResource,
  dialogRow,
  draftRow,
  harness,
  keys,
  mid,
  uid,
  upserts,
  userRow,
  windowResource,
  type Harness,
} from "./test-support"

const message = (chat: number, id: number, from = 2): MessageRow => ({
  kind: "message",
  id: receivedMessageRowId(cid(chat), mid(id)),
  chatId: cid(chat),
  messageId: mid(id),
  fromId: uid(from),
  out: from === 1,
  date: 1_700_000_000 + id,
  text: `message ${id}`,
  state: "sent",
})

/** One account's data: two DMs with last messages, a draft, the user. */
const world = () => {
  const me = userRow(1, "Me")
  const peers = [userRow(2, "Ada"), userRow(3, "Grace")]
  const chats = [chatRow(10, { peerUserId: uid(2), lastMessageId: mid(3) }), chatRow(11, { peerUserId: uid(3), lastMessageId: mid(9) })]
  const dialogs = [dialogRow(10, { peerUserId: uid(2), unreadCount: 1 }), dialogRow(11, { peerUserId: uid(3) })]
  const messages = [message(10, 1, 1), message(10, 2), message(10, 3)]
  const last11 = message(11, 9, 3)
  const draft = draftRow(10, "half a thought")
  return { me, peers, chats, dialogs, messages, last11, draft }
}

const session = (h: Harness, provisional?: ClientSnapshotData) =>
  new AccountSession({
    userId: uid(1),
    token: "secret",
    clock: h.time,
    residentChats: 1,
    connect: () => ({ ...h.connection(), ...(provisional ? { provisional } : {}) }),
  })

/** Deliver the whole world as the core would, to whatever is subscribed. */
const deliver = (h: Harness, w: ReturnType<typeof world>, edit: (row: Row) => Row = (row) => row) => {
  const rows: Row[] = [w.me, ...w.peers, ...w.chats, ...w.dialogs, ...w.messages, w.last11, w.draft].map(edit)
  const lists = []
  const resources = []
  for (const query of h.openSubs()) {
    const sub = h.sub((candidate) => candidate === query)
    if (query.kind === "me") lists.push({ sub, op: "replace" as const, keys: keys(w.me) })
    if (query.kind === "sidebar") lists.push({ sub, op: "replace" as const, keys: keys(...w.dialogs) })
    if (query.kind === "chatWindow") {
      lists.push({ sub, op: "replace" as const, keys: keys(...w.messages) })
      resources.push({ sub, value: windowResource() })
    }
    if (query.kind === "core") resources.push({ sub, value: coreResource() })
  }
  h.endpoint.patch({ rows: upserts(...rows), lists, resources })
}

const exported = async () => {
  const h = harness()
  const w = world()
  const first = session(h)
  const lease = first.openChat(cid(10))
  deliver(h, w)
  await h.flush()
  const data = first.exportProvisional({ chatId: cid(10) })!
  const view = {
    items: first.sidebar.items.peek(),
    item: first.sidebar.items.peek().map((key) => first.sidebar.item(key).peek()),
    rowKeys: lease.model.rowKeys.peek(),
    header: lease.model.header.peek(),
    draft: lease.model.draft.peek(),
    me: first.me.peek(),
  }
  lease.release()
  first.dispose()
  return { w, data: JSON.parse(JSON.stringify(data)) as ClientSnapshotData, view }
}

describe("AccountSession from a boot snapshot", () => {
  it("exports the user, the visible sidebar and the chat window with the rows each needs", async () => {
    const { data, w } = await exported()
    expect(data.queries.map((entry) => entry.query.kind)).toEqual(["me", "sidebar", "chatWindow"])
    const rowKeys = new Set(data.store.rows.map(rowKeyOf))
    for (const row of [w.me, ...w.peers, ...w.chats, ...w.dialogs, ...w.messages, w.last11, w.draft]) {
      expect(rowKeys.has(rowKeyOf(row))).toBe(true)
    }
    expect(data.queries.some((entry) => entry.query.kind === "core")).toBe(false)
  })

  it("restores to the same view state in the same task, before the core answers", async () => {
    const { data, view } = await exported()
    const h = harness()
    const next = session(h, data)
    const lease = next.openChat(cid(10))
    expect(next.restoredFromSnapshot).toBe(true)
    expect(next.sidebar.items.peek()).toEqual(view.items)
    expect(next.sidebar.items.peek().map((key) => next.sidebar.item(key).peek())).toEqual(view.item)
    expect(lease.model.rowKeys.peek()).toEqual(view.rowKeys)
    expect(lease.model.window.peek().ready).toBe(true)
    expect(lease.model.header.peek()).toEqual(view.header)
    // The composer starts from the restored draft, and knows it is not the core's answer.
    expect(view.draft?.text).toBe("half a thought")
    expect(lease.model.draft.peek()).toEqual(view.draft)
    expect(lease.model.draftKnown.peek()).toBe(false)
    expect(next.sidebar.item(view.items[0]!).peek()?.preview).toEqual({ kind: "draft", text: "half a thought" })
    expect(next.me.peek()).toEqual(view.me)
    // One subscription per query: the models took the restored ones over.
    const kinds = h.openSubs().map((query) => query.kind)
    expect(kinds.filter((kind) => kind === "chatWindow")).toHaveLength(1)
    expect(kinds.filter((kind) => kind === "me")).toHaveLength(1)
    expect(h.openSubs().filter((query) => query.kind === "sidebar" && query.mode === "inbox")).toHaveLength(1)
    lease.release()
    next.dispose()
    expect(h.openSubs()).toEqual([])
  })

  it("is ready from the snapshot, and finds the restored chats' dialogs, before the core answers", async () => {
    const { data, w } = await exported()
    const h = harness()
    const next = session(h, data)
    expect(next.sidebar.ready.peek()).toBe(true)
    expect(next.dialogFor(cid(10)).peek()).toMatchObject({ unreadCount: 1 })
    const lease = next.openChat(cid(10))
    expect(lease.model.readState.peek()).toEqual({ unreadCount: 1 })
    expect(w.dialogs[0]!.chatId).toBe(cid(10))
    lease.release()
    next.dispose()
  })

  it("keeps row and item identity when the core confirms equal rows, and replaces changed ones", async () => {
    const { data, w } = await exported()
    const h = harness()
    const next = session(h, data)
    const lease = next.openChat(cid(10))
    const [first, second] = next.sidebar.items.peek()
    const itemA = next.sidebar.item(first!)
    const itemB = next.sidebar.item(second!)
    const renders = { a: 0, b: 0, rows: 0 }
    const stops = [
      effect(() => void (itemA.get(), renders.a++)),
      effect(() => void (itemB.get(), renders.b++)),
      effect(() => void (lease.model.rowKeys.get(), renders.rows++)),
    ]
    const before = { a: itemA.peek(), message: lease.model.row(rowKeyOf(w.messages[0]!)).peek() }
    // The context's first snapshot comes before anything is computed.
    h.endpoint.deliver({ kind: "snapshot", snapshot: { revision: 1, rows: [], lists: [], resources: [], settled: [] } })
    await h.flush()
    expect(next.sidebar.items.peek()).toHaveLength(2)
    // Then the real rows: the same except a new unread in Grace's chat.
    deliver(h, w, (row) => (row.kind === "dialog" && row.chatId === cid(11) ? { ...row, unreadCount: 4 } : { ...row }))
    await h.flush()
    expect(itemA.peek()).toBe(before.a)
    expect(itemB.peek()?.unreadCount).toBe(4)
    expect(lease.model.row(rowKeyOf(w.messages[0]!)).peek()).toBe(before.message)
    expect(renders).toEqual({ a: 1, b: 2, rows: 1 })
    expect(lease.model.draft.peek()?.text).toBe("half a thought")
    expect(next.client.store.provisionalSubs.peek().size).toBe(0)
    for (const stop of stops) stop()
    lease.release()
    next.dispose()
  })

  it("releases a restored chat window no pane took once the core is ready", async () => {
    const { data } = await exported()
    const h = harness()
    const next = session(h, data)
    expect(h.openSubs().some((query) => query.kind === "chatWindow")).toBe(true)
    h.endpoint.patch({ resources: [{ sub: h.sub((query) => query.kind === "core"), value: coreResource() }] })
    await h.flush()
    expect(h.openSubs().some((query) => query.kind === "chatWindow")).toBe(false)
    next.dispose()
  })

  it("brings the open thread's people back with it, in the subscription the thread takes over", async () => {
    const h = harness()
    const first = session(h)
    const lease = first.openChat(cid(12))
    const thread = chatRow(12, { title: "Plans" })
    const member: MemberRow = { kind: "member", id: memberRowId({ chatId: cid(12) }, uid(2)), chatId: cid(12), userId: uid(2), role: "member" }
    h.endpoint.patch({ rows: upserts(thread, member, userRow(2, "Ada")), lists: [{ sub: h.sub((query) => query.kind === "chat" && query.chatId === cid(12)), op: "replace", keys: keys(thread) }] })
    await h.flush()
    // Nobody shows them yet: not asked for, not exported.
    expect(first.exportProvisional({ chatId: cid(12) })!.queries.some((entry) => entry.query.kind === "chatParticipants")).toBe(false)
    const people = first.chats.peek(cid(12))!.roster.peek()!
    h.endpoint.patch({
      lists: [
        { sub: people.sub, op: "replace", keys: keys(member) },
        { sub: h.sub((query) => query.kind === "chatWindow"), op: "replace", keys: [rowKeyOf(thread)] },
      ],
      resources: [{ sub: people.sub, value: { kind: "roster", complete: true, loading: false } }],
    })
    await h.flush()
    const data = first.exportProvisional({ chatId: cid(12) })!
    lease.release()
    first.dispose()

    const later = harness()
    const next = session(later, data)
    const again = next.openChat(cid(12))
    expect(again.model.roster.peek()?.list.peek()).toEqual(keys(member))
    expect(next.client.store.peekRow(rowKeyOf(userRow(2, "Ada")))).toMatchObject({ firstName: "Ada" })
    expect(later.openSubs().filter((query) => query.kind === "chatParticipants")).toHaveLength(1)
    again.release()
    next.dispose()
  })

  it("brings back what the open thread shows of its agents, while it shows it", async () => {
    const h = harness()
    const first = session(h)
    const lease = first.openChat(cid(12))
    const query = { kind: "chatAgents", chatId: cid(12) } as const
    const shown = lease.model.showBeside(query)
    // Not answered yet: nothing to paint from.
    expect(first.exportProvisional({ chatId: cid(12) })!.queries.some((entry) => entry.query.kind === "chatAgents")).toBe(false)
    const agents = { kind: "chatAgents", agents: [{ botUserId: uid(2), settings: true, output: false }] } satisfies ResourceValue
    h.endpoint.patch({ rows: upserts(chatRow(12), userRow(2, "Codex", { bot: true })), lists: [{ sub: shown.sub, op: "replace", keys: keys(userRow(2, "Codex")) }], resources: [{ sub: shown.sub, value: agents }] })
    await h.flush()
    const data = first.exportProvisional({ chatId: cid(12) })!
    shown.unsubscribe()
    expect(first.exportProvisional({ chatId: cid(12) })!.queries.some((entry) => entry.query.kind === "chatAgents")).toBe(false)
    lease.release()
    first.dispose()

    const later = harness()
    const next = session(later, data)
    const again = next.openChat(cid(12))
    expect(again.model.showBeside(query).resource.peek()).toEqual(agents)
    expect(later.openSubs().filter((open) => open.kind === "chatAgents")).toHaveLength(1)
    again.release()
    next.dispose()
  })

  it("does not hand a restored window to a chat opened at a message", async () => {
    const { data } = await exported()
    const h = harness()
    const next = session(h, data)
    const lease = next.openChat(cid(10), { around: mid(2) })
    const windows = h.openSubs().filter((query) => query.kind === "chatWindow")
    expect(windows).toHaveLength(2)
    expect(lease.model.window.peek().ready).toBe(false)
    lease.release()
    next.dispose()
  })

  it("names the rows a row needs", () => {
    const w = world()
    expect(relatedRowKeys(w.dialogs[0]!)).toEqual(["chat:10", "user:2", "draft:10"])
    expect(relatedRowKeys(w.chats[0]!)).toEqual(["user:2", `message:${receivedMessageRowId(cid(10), mid(3))}`])
    // The header's second line, "Space / Parent chat".
    expect(relatedRowKeys({ kind: "chat", id: cid(11), spaceId: spaceId(9), parentChatId: cid(10) })).toEqual(["space:9", "chat:10"])
    expect(relatedRowKeys(w.messages[1]!)).toEqual(["user:2", "chat:10", "draft:10"])
    expect(relatedRowKeys(w.me)).toEqual([])
  })
})

export type { SidebarItem }
