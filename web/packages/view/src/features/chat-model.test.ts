import { describe, expect, it } from "vitest"
import type { Intent, MessageRow } from "@inline/core-protocol"
import { rowKey, sentMessageRowId } from "@inline/core-protocol"
import { spaceId as sid, type ChatID } from "@inline/ids"
import { message } from "@inline/reactive/testing"
import { ChatModel, composerOutcome, rosterQuery } from "./chat-model"
import { DraftSaves } from "./drafts"
import { chatRow, cid, dialogRow, draftRow, harness, keys, mid, uid, upserts, userRow, windowResource } from "./test-support"

const me = uid(1)

const setup = (options: { anchor?: "latest" } = {}) => {
  const h = harness()
  let nextKey = 100
  const drafts = new DraftSaves(h.client)
  const model = new ChatModel({
    client: h.client,
    chatId: cid(5),
    userId: me,
    clock: h.time,
    drafts,
    now: () => 1_800_000_000_000,
    random: () => 0.5,
    newClientKey: () => String(nextKey++),
    ...(options.anchor ? { anchor: options.anchor } : {}),
  })
  const release = model.retain()
  const windowSub = h.sub((query) => query.kind === "chatWindow")
  const history = [message(5, 1, "one"), message(5, 2, "two")]
  const openWindow = async (resource = windowResource()) => {
    h.endpoint.patch({
      rows: upserts(...history, chatRow(5, { title: "Ops" })),
      lists: [{ sub: windowSub, op: "replace", keys: keys(...history) }],
      resources: [{ sub: windowSub, value: resource }],
    })
    await h.flush()
  }
  return { ...h, model, drafts, release, windowSub, history, openWindow }
}

const lastIntent = (s: ReturnType<typeof setup>) => {
  const command = s.endpoint.commands("intent").at(-1)!
  return { tx: command.tx, intent: command.intent }
}

describe("ChatModel", () => {
  it("asks for the chat's people once, when they are first shown, and keeps them as long as the model", async () => {
    const s = setup()
    const asked = () => s.openSubs().filter((query) => query.kind === "chatParticipants")
    await s.openWindow()
    expect(asked()).toEqual([])
    expect(s.model.roster).toBe(s.model.roster)
    expect(asked()).toEqual([{ kind: "chatParticipants", chatId: cid(5) }])
    s.release()
    expect(asked()).toEqual([])
    expect(s.model.roster.peek()).toBeUndefined()
  })

  it("takes a chat's people from where the Mac does: a subthread's top chat, a public thread's space", () => {
    const space = sid("7")
    const chats = new Map([
      chatRow(5, { spaceId: space }),
      chatRow(6, { parentChatId: cid(5) }),
      chatRow(7, { parentChatId: cid(6) }),
      chatRow(8, { spaceId: space, isPublic: true }),
      chatRow(9, { parentChatId: cid(8) }),
      chatRow(10, { parentChatId: cid(11) }),
    ].map((row) => [row.id, row]))
    const of = (n: number) => rosterQuery(cid(n), (id) => chats.get(id))
    expect(of(5)).toEqual({ kind: "chatParticipants", chatId: cid(5) })
    expect(of(7)).toEqual({ kind: "chatParticipants", chatId: cid(5) })
    expect(of(8)).toEqual({ kind: "spaceMembers", spaceId: space })
    expect(of(9)).toEqual({ kind: "spaceMembers", spaceId: space })
    // Its parent is not on the device: its own.
    expect(of(10)).toEqual({ kind: "chatParticipants", chatId: cid(10) })
    expect(of(11)).toBeUndefined()
  })

  it("subscribes to the window at the unread line, the chat and the draft", () => {
    const s = setup()
    expect(s.openSubs()).toEqual([
      { kind: "chatWindow", chatId: cid(5), anchor: "unread" },
      { kind: "chat", chatId: cid(5) },
      { kind: "draft", chatId: cid(5) },
    ])
    expect(s.model.window.peek()).toMatchObject({ ready: false, loading: "initial" })
  })

  it("keeps what its agents work on, and asks nothing about agents in a chat with a person", async () => {
    const s = setup()
    const work = s.model.agentWork
    const asked = () => s.openSubs().filter((query) => query.kind === "agentWork").length
    s.endpoint.patch({ rows: upserts(chatRow(5, { peerUserId: uid(9) }), userRow(9, "Grace")) })
    await s.flush()
    expect(asked()).toBe(0)
    s.endpoint.patch({ rows: upserts(userRow(9, "Codex", { bot: true })) })
    await s.flush()
    expect(asked()).toBe(1)
    // Shown again: the same one, with what it says.
    expect(s.model.agentWork).toBe(work)
    s.model.dispose()
    expect(asked()).toBe(0)
  })

  it("asks for its agents when it is about to be opened, and hands that to what shows them", async () => {
    const s = setup()
    const beside = () => s.openSubs().filter(({ kind }) => kind === "chatAgents" || kind === "agentSettings" || kind === "agentWork")
    s.model.warmBeside()
    expect(beside()).toEqual([])
    s.endpoint.patch({ rows: upserts(chatRow(5, { agent: { botUserId: uid(9) } })) })
    await s.flush()
    const agents = { kind: "chatAgents", chatId: cid(5) } as const
    const settings = { kind: "agentSettings", chatId: cid(5), botUserId: uid(9) } as const
    expect(beside()).toEqual(expect.arrayContaining([agents, settings, { kind: "agentWork", chatId: cid(5) }]))
    const shown = [s.model.showBeside(agents), s.model.showBeside(settings)]
    expect(beside()).toHaveLength(3)
    for (const handle of shown) handle.unsubscribe()
    expect(beside()).toHaveLength(1)
    s.model.dispose()
    expect(beside()).toEqual([])
  })

  it("exposes rows by key, the window state and the header", async () => {
    const s = setup()
    await s.openWindow(windowResource({ hasOlder: true, unreadBoundary: mid(1) }))
    expect(s.model.rowKeys.peek()).toEqual(keys(...s.history))
    expect(s.model.row(keys(s.history[1]!)[0]!).peek()?.text).toBe("two")
    expect(s.model.window.peek()).toEqual({
      ready: true,
      hasOlder: true,
      hasNewer: false,
      atLatest: true,
      loading: "none",
      unreadBoundary: mid(1),
    })
    expect(s.model.header.peek()).toMatchObject({ title: "Ops", isDirect: false, peerIsBot: false })
    s.model.ensureOlder()
    s.model.request({ around: mid(1) })
    expect(s.endpoint.commands("ensure").map((c) => c.range)).toEqual(["older", { around: mid(1) }])
  })

  it("subscribes to a direct message's peer and titles the chat with the peer's name", async () => {
    const s = setup()
    s.endpoint.patch({ rows: upserts(chatRow(5, { peerUserId: uid(9) })) })
    await s.flush()
    // The effect follows the chat row, so the subscription starts once it is read.
    expect(s.openSubs()).toContainEqual({ kind: "user", userId: uid(9) })
    s.endpoint.patch({ rows: upserts(userRow(9, "Grace", { lastName: "Hopper", bot: true })) })
    await s.flush()
    expect(s.model.header.peek()).toMatchObject({ title: "Grace Hopper", isDirect: true, peerIsBot: true })
  })

  it("says where a thread lives: its space, and the chat of the message it answers", async () => {
    const s = setup()
    const place = () => s.model.header.peek().place
    expect(place()).toBeUndefined()
    s.endpoint.patch({ rows: upserts(chatRow(5, { spaceId: sid(9) })) })
    await s.flush()
    // Nothing to name until the space is here.
    expect(place()).toBeUndefined()
    s.endpoint.patch({ rows: upserts({ kind: "space", id: sid(9), name: "Work" }) })
    await s.flush()
    expect(place()).toEqual({ space: { id: sid(9), name: "Work" } })

    s.endpoint.patch({ rows: upserts(chatRow(5, { spaceId: sid(9), parentChatId: cid(6), parentMessageId: mid(3) })) })
    await s.flush()
    expect(place()?.parent).toEqual({ chatId: cid(6), messageId: mid(3), title: "Thread" })
    s.endpoint.patch({ rows: upserts(chatRow(6, { peerUserId: uid(9) }), userRow(9, "Grace", { lastName: "Hopper" })) })
    await s.flush()
    expect(place()?.parent?.title).toBe("Grace Hopper")

    // A direct chat says nothing of the kind.
    s.endpoint.patch({ rows: upserts(chatRow(5, { spaceId: sid(9), peerUserId: uid(9) })) })
    await s.flush()
    expect(place()).toBeUndefined()
  })

  it("shows a send in the list in the same task and keeps its key when the core confirms it", async () => {
    const s = setup()
    await s.openWindow()
    const handle = s.model.send("hello", [], undefined)
    const key = rowKey("message", sentMessageRowId(cid(5), "100"))
    expect(handle.rowKey).toBe(key)
    // Readable before any frame or microtask.
    expect(s.model.rowKeys.peek()).toEqual([...keys(...s.history), key])
    const echo = s.model.row(key).peek()!
    expect(echo).toMatchObject({ text: "hello", state: "sending", out: true, fromId: me, date: 1_800_000_000 })

    const { tx, intent } = lastIntent(s)
    expect(intent).toEqual({ kind: "sendText", chatId: cid(5), clientKey: "100", text: "hello", date: 1_800_000_000 })
    expect(handle.tx).toBe(tx)

    // The core commits the same row, then the server assigns its ID.
    const committed: MessageRow = { ...echo }
    s.endpoint.patch({
      rows: upserts(committed),
      lists: [{ sub: s.windowSub, op: "splice", index: 2, remove: 0, insert: [key] }],
      settled: [{ tx, status: "accepted", rows: [key] }],
    })
    await s.flush()
    expect(await handle).toEqual({ status: "accepted", tx, rowKey: key, clientKey: "100" })
    expect(s.model.rowKeys.peek()).toEqual([...keys(...s.history), key])

    s.endpoint.patch({ rows: upserts({ ...committed, messageId: mid(3), state: "sent" }), settled: [{ tx, status: "confirmed" }] })
    await s.flush()
    expect(s.model.rowKeys.peek()).toEqual([...keys(...s.history), key])
    expect(s.model.row(key).peek()).toMatchObject({ messageId: mid(3), state: "sent" })
  })

  it("a send consumes the draft revision it was made from, and its row carries the transaction ID", async () => {
    const s = setup()
    await s.openWindow()
    const outcome = s.model.sendFromComposer({ kind: "send", text: "from the draft", entities: [], revision: 7 })
    const { tx, intent } = lastIntent(s)
    expect(intent).toMatchObject({ kind: "sendText", text: "from the draft", draftRevision: 7 })
    const key = rowKey("message", sentMessageRowId(cid(5), "100"))
    // The prediction is the core's row as it will be while the send is in the outbox (`MessageRow.tx`).
    const echo = s.model.row(key).peek()!
    expect(echo.tx).toBe(tx)
    expect(s.model.rowKeys.peek()).toEqual([...keys(...s.history), key])
    s.endpoint.patch({
      rows: upserts({ ...echo }),
      lists: [{ sub: s.windowSub, op: "splice", index: 2, remove: 0, insert: [key] }],
      settled: [{ tx, status: "accepted", rows: [key] }],
    })
    await s.flush()
    expect(await outcome).toEqual({ status: "accepted" })
    expect(s.model.rowKeys.peek()).toEqual([...keys(...s.history), key])

    // A retry after an uncertain result sends the same revision again.
    const plain = s.model.send("no draft", [], undefined)
    expect(lastIntent(s).intent).not.toHaveProperty("draftRevision")
    s.endpoint.patch({ settled: [{ tx: plain.tx, status: "rejected", reason: "storageFull" }] })
    const maybe = s.model.send("maybe", [], undefined, { draftRevision: 9 })
    s.endpoint.patch({ settled: [{ tx: maybe.tx, status: "uncertain" }] })
    await s.flush()
    const result = await maybe
    if (result.status !== "uncertain") throw new Error("expected uncertain")
    result.retry()
    expect(lastIntent(s).intent).toMatchObject({ draftRevision: 9, clientKey: result.clientKey })

    // The stored draft was not known yet: it is not this send's to take.
    void s.model.sendFromComposer({ kind: "send", text: "early", entities: [], revision: 90, keepDraft: true })
    expect(lastIntent(s).intent).not.toHaveProperty("draftRevision")
    expect(lastIntent(s).intent).not.toHaveProperty("keepDraft")
  })

  it("a rejected send (storage full) leaves nothing in the list and says why", async () => {
    const s = setup()
    await s.openWindow()
    const handle = s.model.send("too much", undefined, mid(2))
    expect(s.model.rowKeys.peek()).toHaveLength(3)
    expect(lastIntent(s).intent).toMatchObject({ replyToMessageId: mid(2) })
    s.endpoint.patch({ settled: [{ tx: handle.tx, status: "rejected", reason: "storageFull" }] })
    await s.flush()
    const result = await handle
    expect(result).toEqual({ status: "rejected", tx: handle.tx, reason: "storageFull", retryable: true })
    expect(composerOutcome(result)).toEqual({ status: "rejected", reason: "storageFull" })
    expect(s.model.rowKeys.peek()).toEqual(keys(...s.history))
    expect(s.model.row(handle.rowKey).peek()).toBeUndefined()
  })

  it("an uncertain send keeps the text and a retry cannot double the message", async () => {
    const s = setup()
    await s.openWindow()
    const outcome = s.model.sendFromComposer({ kind: "send", text: "maybe", entities: [], revision: 4 })
    const first = lastIntent(s)
    s.endpoint.patch({ settled: [{ tx: first.tx, status: "uncertain" }] })
    await s.flush()
    expect(await outcome).toEqual({ status: "rejected", reason: "uncertain" })

    // The composer sends the same revision again: same client key, new transaction.
    const again = s.model.send("maybe", [], undefined, { draftRevision: 4 })
    const second = lastIntent(s)
    expect(second.tx).not.toBe(first.tx)
    expect((second.intent as Extract<Intent, { kind: "sendText" }>).clientKey).toBe(
      (first.intent as Extract<Intent, { kind: "sendText" }>).clientKey,
    )
    s.endpoint.patch({ settled: [{ tx: second.tx, status: "uncertain" }] })
    await s.flush()
    const result = await again
    expect(result.status).toBe("uncertain")
    if (result.status !== "uncertain") return
    const retried = result.retry()
    expect(retried.clientKey).toBe(result.clientKey)
    s.endpoint.patch({ settled: [{ tx: retried.tx, status: "accepted" }] })
    await s.flush()
    expect((await retried).status).toBe("accepted")

    // A different revision is a new message.
    s.model.send("maybe", [], undefined, { draftRevision: 5 })
    expect((lastIntent(s).intent as Extract<Intent, { kind: "sendText" }>).clientKey).not.toBe(result.clientKey)
  })

  it("moves a window that is not at latest instead of appending after a gap", async () => {
    const s = setup()
    await s.openWindow(windowResource({ atLatest: false, hasNewer: true }))
    const handle = s.model.send("from history", [], undefined)
    expect(s.model.rowKeys.peek()).toEqual(keys(...s.history))
    expect(s.model.row(handle.rowKey).peek()?.text).toBe("from history")
    expect(s.endpoint.commands("ensure").map((c) => c.range)).toEqual(["latest"])
  })

  it("keeps the model alive for a send in flight after its last user leaves", async () => {
    const s = setup()
    await s.openWindow()
    const handle = s.model.send("bye", [], undefined)
    s.release()
    expect(s.model.disposed).toBe(false)
    expect(s.openSubs()).toHaveLength(3)
    s.endpoint.patch({ settled: [{ tx: handle.tx, status: "accepted" }] })
    await s.flush()
    expect((await handle).status).toBe("accepted")
    expect(s.model.disposed).toBe(true)
    expect(s.openSubs()).toEqual([])
  })

  it("saves the draft and exposes the saved draft row", async () => {
    const s = setup()
    s.model.saveDraft("draft text", [], 3)
    expect(lastIntent(s).intent).toEqual({ kind: "saveDraft", chatId: cid(5), text: "draft text", revision: 3 })
    s.endpoint.patch({ rows: upserts(draftRow(5, "draft text", 3)) })
    await s.flush()
    expect(s.model.draft.peek()).toMatchObject({ text: "draft text", revision: 3 })
  })

  it("gives an unfinished edit to the chat's next model, once", () => {
    const s = setup()
    const edit = { messageId: mid(2), text: "two, and", entities: [] }
    s.model.keepUnfinishedEdit(edit)
    expect(s.drafts.unsaved).toBe(true)
    // The chat left the cache: a new model, the session's drafts.
    const model = (chatId: ChatID) => new ChatModel({ client: s.client, chatId, userId: me, clock: s.time, drafts: s.drafts })
    expect(model(cid(6)).takeUnfinishedEdit()).toBeUndefined()
    expect(model(cid(5)).takeUnfinishedEdit()).toEqual(edit)
    expect(s.model.takeUnfinishedEdit()).toBeUndefined()
    expect(s.drafts.unsaved).toBe(false)
  })

  it("keeps nothing unfinished of a chat that is gone: a hidden tab would wait for it for ever", async () => {
    const s = setup()
    const window = { kind: "window", hasOlder: false, hasNewer: false, atLatest: true, loading: "none" } as const
    const sub = s.model.windowSubscription.sub
    s.endpoint.patch({ resources: [{ sub, value: window }] })
    await s.flush()
    s.model.keepLeftReply(mid(2))
    expect(s.drafts.unsaved).toBe(true)
    s.drafts.forget(cid(5))
    expect(s.drafts.unsaved).toBe(false)
    s.endpoint.patch({ resources: [{ sub, value: { ...window, noAccess: true } }] })
    await s.flush()
    s.model.keepLeftReply(mid(2))
    s.model.keepUnfinishedEdit({ messageId: mid(2), text: "two, and", entities: [] })
    expect(s.drafts.unsaved).toBe(false)
  })

  it("keeps a draft the core could not store as the chat's draft, until a save or a send of it commits", async () => {
    const s = setup()
    const refuse = async () => {
      s.endpoint.patch({ settled: [{ tx: lastIntent(s).tx, status: "rejected", reason: "storageFull" }] })
      await s.flush()
    }
    s.model.saveDraft("first", [], 3)
    expect(s.model.draft.peek()).toBeUndefined()
    await refuse()
    expect(s.model.draft.peek()).toMatchObject({ text: "first", revision: 3 })
    expect(s.drafts.unsaved).toBe(true)

    // Emptied again: nothing is left to keep, stored or not.
    s.model.saveDraft("", [], 4)
    await refuse()
    expect(s.model.draft.peek()).toBeUndefined()

    s.model.saveDraft("second", [], 5)
    await refuse()
    s.model.saveDraft("second one", [], 6)
    s.endpoint.patch({ settled: [{ tx: lastIntent(s).tx, status: "accepted" }], rows: upserts(draftRow(5, "second one", 6)) })
    await s.flush()
    expect(s.model.draft.peek()).toMatchObject({ text: "second one", revision: 6 })
    expect(s.drafts.unsaved).toBe(false)

    s.endpoint.patch({ rows: [{ op: "remove", kind: "draft", id: cid(5) }] })
    s.model.saveDraft("third", [], 9)
    await refuse()
    s.model.draftSent(9)
    expect(s.model.draft.peek()).toBeUndefined()
    expect(s.drafts.unsaved).toBe(false)
  })

  it("saves a draft after its chat left the cache", () => {
    const s = setup()
    s.model.dispose()
    s.model.saveDraft("refused late", [], 3)
    expect(lastIntent(s).intent).toMatchObject({ kind: "saveDraft", text: "refused late" })
  })

  it("reads the unread state from the dialog it is given", async () => {
    const h = harness()
    const dialog = { get: () => dialogRow(5, { unreadCount: 4, readMaxId: mid(2) }), peek: () => dialogRow(5) }
    const model = new ChatModel({ client: h.client, chatId: cid(5), userId: me, clock: h.time, dialog })
    expect(model.readState.get()).toEqual({ unreadCount: 4, readMaxId: mid(2) })
    model.dispose()
    expect(h.openSubs()).toEqual([])
  })
})

describe("ChatModel.markRead", () => {
  const reads = (s: ReturnType<typeof setup>) =>
    s.endpoint
      .commands("intent")
      .filter((command) => command.intent.kind === "markRead")
      .map((command) => ({ tx: command.tx, maxId: (command.intent as Extract<Intent, { kind: "markRead" }>).maxId }))

  it("sends one frontier at a time, coalesces higher ones and never goes lower", async () => {
    const s = setup()
    s.model.markRead(mid(10))
    s.model.markRead(mid(5))
    s.model.markRead(mid(12))
    s.model.markRead(mid(15))
    expect(reads(s).map((r) => r.maxId)).toEqual([mid(10)])
    s.endpoint.patch({ settled: [{ tx: reads(s)[0]!.tx, status: "accepted" }] })
    await s.flush()
    // The waiting frontier was replaced by the highest one asked for.
    expect(reads(s).map((r) => r.maxId)).toEqual([mid(10), mid(15)])
    s.endpoint.patch({ settled: [{ tx: reads(s)[1]!.tx, status: "accepted" }] })
    await s.flush()
    expect(s.model.readFrontier).toBe(mid(15))
    s.model.markRead(mid(15))
    s.model.markRead(mid(9))
    expect(reads(s)).toHaveLength(2)
    // Numeric order, not string order.
    s.model.markRead(mid(100))
    expect(reads(s).map((r) => r.maxId)).toEqual([mid(10), mid(15), mid(100)])
  })

  it("retries a failed frontier from 0.5 s, doubling to 8 s, and resets on success", async () => {
    const s = setup()
    s.model.markRead(mid(20))
    const delays: number[] = []
    for (let attempt = 0; attempt < 7; attempt++) {
      const pending = reads(s)
      s.endpoint.patch({ settled: [{ tx: pending.at(-1)!.tx, status: "rejected", reason: "unavailable" }] })
      await s.flush()
      const before = reads(s).length
      let waited = 0
      while (reads(s).length === before) {
        s.time.advance(100)
        waited += 100
        await s.flush()
        if (waited > 20_000) throw new Error("no retry")
      }
      delays.push(waited)
    }
    expect(delays).toEqual([500, 1000, 2000, 4000, 8000, 8000, 8000])
    expect(new Set(reads(s).map((r) => r.maxId))).toEqual(new Set([mid(20)]))

    // A higher frontier asked for while waiting goes out with the retry.
    s.model.markRead(mid(25))
    s.endpoint.patch({ settled: [{ tx: reads(s).at(-1)!.tx, status: "rejected", reason: "storageFull" }] })
    await s.flush()
    s.time.advance(8000)
    await s.flush()
    expect(reads(s).at(-1)!.maxId).toBe(mid(25))
    s.endpoint.patch({ settled: [{ tx: reads(s).at(-1)!.tx, status: "accepted" }] })
    await s.flush()

    // After a success the backoff starts again at 0.5 s.
    s.model.markRead(mid(30))
    s.endpoint.patch({ settled: [{ tx: reads(s).at(-1)!.tx, status: "uncertain" }] })
    await s.flush()
    const count = reads(s).length
    s.time.advance(499)
    await s.flush()
    expect(reads(s)).toHaveLength(count)
    s.time.advance(1)
    await s.flush()
    expect(reads(s)).toHaveLength(count + 1)
  })

  it("does not retry a permanent rejection, and stops retrying when disposed", async () => {
    const s = setup()
    s.model.markRead(mid(7))
    s.endpoint.patch({ settled: [{ tx: reads(s)[0]!.tx, status: "rejected", reason: "invalid" }] })
    await s.flush()
    s.time.advance(10_000)
    await s.flush()
    expect(reads(s)).toHaveLength(1)

    s.model.markRead(mid(8))
    s.endpoint.patch({ settled: [{ tx: reads(s)[1]!.tx, status: "rejected", reason: "unavailable" }] })
    await s.flush()
    s.release()
    s.time.advance(10_000)
    await s.flush()
    expect(reads(s)).toHaveLength(2)
  })
})
