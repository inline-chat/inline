import { memberRowId, rowKey, rowKeyOf, type MemberRow, type WindowResource } from "@inline/core-protocol"
import type { SpaceID, UserID } from "@inline/ids"
import { manualTime } from "@inline/reactive"
import { AccountSession } from "@inline/view/features"
import { describe, expect, it } from "vitest"
import { coreHarness, microtasks } from "../test-fixtures"
import { captureBootSnapshot } from "./capture"
import { BOOT_SNAPSHOT_BUDGET, SNAPSHOT_SIDEBAR_ITEMS, SNAPSHOT_WINDOW_ROWS, parseBootSnapshot } from "./format"
import { provisionalData } from "./restore"
import { account, answer, chat, cid, mid, uid, user, type Account } from "./test-support"

const running = async (data: Account, place?: number) => {
  const time = manualTime()
  const core = coreHarness(time)
  const session = new AccountSession({ userId: uid(7), token: "t7", clock: time, connect: () => core.connection })
  session.workspace.open({ kind: "chat", chatId: cid(1) })
  if (place !== undefined) session.workspace.viewState.set({ kind: "chat", chatId: cid(1) }, { place: { messageId: mid(place), offset: 12 } })
  const lease = session.openChat(cid(1))
  answer(core, data)
  time.frame()
  await microtasks()
  return { session, lease, core, time }
}

const options = { now: () => 5 }

const windowOf = (capture: NonNullable<ReturnType<typeof captureBootSnapshot>>) => {
  const sub = capture.snapshot.client.queries.find((entry) => entry.query.kind === "chatWindow")?.sub
  return capture.snapshot.client.store.lists.find((list) => list.sub === sub)
}

describe("capturing the boot snapshot", () => {
  it("keeps what is on screen: the user, the sidebar, the open chat's window and the rows they need", async () => {
    const data = account()
    const { session } = await running(data)
    const capture = captureBootSnapshot(session, options)!
    expect(capture.dropped).toEqual([])
    expect(capture.snapshot).toMatchObject({ user: uid(7), savedAt: 5, chat: { chatId: cid(1) } })
    expect(capture.snapshot.client.queries.map((entry) => entry.query.kind)).toEqual(["me", "sidebar", "chatWindow"])
    const keys = new Set(capture.snapshot.client.store.rows.map(rowKeyOf))
    for (const row of [data.me, ...data.dialogs, ...data.chats, ...data.peers, ...data.lasts, ...data.window, ...data.drafts]) {
      expect(keys.has(rowKeyOf(row))).toBe(true)
    }
    // The visit's unread line is not carried over; the core's window brings the new one.
    const resource = windowOf(capture)?.resource as WindowResource
    expect(resource.unreadBoundary).toBeUndefined()
    expect(resource.loading).toBe("none")
    expect(JSON.parse(capture.text)).toEqual(capture.snapshot)
    expect(capture.text).not.toContain("t7")
  })

  it("cuts the window around the saved reading place and asks the core for the same place", async () => {
    const data = account({ messages: 200 })
    const { session } = await running(data, 120)
    const capture = captureBootSnapshot(session, options)!
    const window = windowOf(capture)!
    expect(window.keys).toHaveLength(SNAPSHOT_WINDOW_ROWS)
    expect(window.keys[0]).toBe(rowKeyOf(data.window[109]!))
    expect(window.keys).toContain(rowKeyOf(data.window[119]!))
    expect(window.resource).toMatchObject({ hasOlder: true, hasNewer: true, atLatest: false })
    expect(capture.snapshot.chat).toEqual({ chatId: cid(1), around: mid(120) })
    const restored = provisionalData(capture.snapshot)
    expect(restored.queries.find((entry) => entry.query.kind === "chatWindow")?.query).toEqual({
      kind: "chatWindow",
      chatId: cid(1),
      anchor: { around: mid(120) },
    })
  })

  it("keeps the newest rows when the reader was at the end", async () => {
    const data = account({ messages: 200 })
    const { session } = await running(data)
    const capture = captureBootSnapshot(session, options)!
    const window = windowOf(capture)!
    expect(window.keys.at(-1)).toBe(rowKeyOf(data.window[199]!))
    expect(window.keys).toHaveLength(SNAPSHOT_WINDOW_ROWS)
    expect(window.resource).toMatchObject({ hasOlder: true, hasNewer: false, atLatest: true })
    expect(provisionalData(capture.snapshot).queries.find((entry) => entry.query.kind === "chatWindow")?.query).toMatchObject({
      anchor: "unread",
    })
  })

  it("keeps the first screens of a long sidebar", async () => {
    const data = account({ chats: 300 })
    const { session } = await running(data)
    const capture = captureBootSnapshot(session, options)!
    const sub = capture.snapshot.client.queries.find((entry) => entry.query.kind === "sidebar")?.sub
    expect(capture.snapshot.client.store.lists.find((list) => list.sub === sub)?.keys).toHaveLength(SNAPSHOT_SIDEBAR_ITEMS)
    expect(capture.snapshot.client.store.rows.some((row) => row.kind === "dialog" && row.id === "200")).toBe(false)
    expect(capture.text.length).toBeLessThan(BOOT_SNAPSHOT_BUDGET)
  })

  it("counts for that the rows that show, and keeps what a closed one hides, and that it does", async () => {
    const data = account({ chats: 200 })
    const { session, core, time } = await running(data)
    const key = (n: number) => rowKey("dialog", String(n))
    // 97 chats are closed away under the second row.
    const parents = Object.fromEntries(Array.from({ length: 97 }, (_, i) => [key(i + 3), key(2)]))
    core.endpoint.patch({ resources: [{ sub: session.sidebar.subscription.sub, value: { kind: "sidebar", parents } }] })
    session.sidebar.setExpanded(key(2), false)
    time.frame()
    const { client } = captureBootSnapshot(session, options)!.snapshot
    const list = client.store.lists.find(({ resource }) => resource?.kind === "sidebar")!
    expect(list.resource).toEqual({ kind: "sidebar", parents })
    expect(list.keys).toHaveLength(SNAPSHOT_SIDEBAR_ITEMS + 97)
    expect(client.store.rows.some((row) => row.kind === "dialog" && row.id === "157")).toBe(true)
  })

  it("drops the chat window first when over the budget, then halves the sidebar", async () => {
    const data = account({ chats: 40, messages: 60, text: (id) => `${id} `.padEnd(1_000, "x") })
    const { session } = await running(data)
    const full = captureBootSnapshot(session, options)!
    expect(full.dropped).toEqual([])

    const noChat = captureBootSnapshot(session, { ...options, budget: full.text.length - 1 })!
    expect(noChat.dropped).toEqual(["chat"])
    expect(noChat.snapshot.chat).toBeUndefined()
    expect(noChat.snapshot.client.queries.map((entry) => entry.query.kind)).toEqual(["me", "sidebar"])
    // The open chat's own messages went with its window; the sidebar's last messages stayed.
    expect(noChat.snapshot.client.store.rows.some((row) => row.kind === "message" && row.chatId === cid(1) && row.messageId === mid(30))).toBe(false)
    expect(noChat.snapshot.client.store.rows.filter((row) => row.kind === "dialog")).toHaveLength(40)

    const half = captureBootSnapshot(session, { ...options, budget: noChat.text.length - 1 })!
    expect(half.dropped).toEqual(["chat", "sidebarRows"])
    expect(half.snapshot.client.store.rows.filter((row) => row.kind === "dialog")).toHaveLength(20)
    expect(half.text.length).toBeLessThan(noChat.text.length)

    expect(captureBootSnapshot(session, { ...options, budget: 10 })).toBeUndefined()
  })

  const withPeople = async (count: number) => {
    const data = account()
    const thread = chat(1, { spaceId: "9" as SpaceID, isPublic: true })
    delete (thread as { peerUserId?: UserID }).peerUserId
    data.chats[0] = thread
    const { session, lease, core, time } = await running(data)
    expect(lease.model.roster.peek()).toBeDefined()
    const members = Array.from({ length: count }, (_, i): MemberRow => ({
      kind: "member",
      id: memberRowId({ spaceId: "9" as SpaceID }, uid(200 + i)),
      spaceId: "9" as SpaceID,
      userId: uid(200 + i),
      role: "member",
    }))
    core.endpoint.patch({
      rows: [...members, ...members.map((row) => user(Number(row.userId), `Member ${row.userId}`))].map((row) => ({ op: "upsert" as const, row })),
      lists: [{ sub: core.sub((query) => query.kind === "spaceMembers"), op: "replace", keys: members.map(rowKeyOf) }],
      resources: [
        { sub: core.sub((query) => query.kind === "spaceMembers"), value: { kind: "roster", complete: true, loading: false } },
      ],
    })
    time.frame()
    return { session, members }
  }

  it("keeps the header's faces and how many people there are, not everybody's rows", async () => {
    const { session, members } = await withPeople(400)
    const capture = captureBootSnapshot(session, options)!
    const { client } = capture.snapshot
    const sub = client.queries.find((entry) => entry.query.kind === "spaceMembers")?.sub
    expect(client.store.lists.find((list) => list.sub === sub)?.keys).toHaveLength(400)
    expect(client.store.rows.filter((row) => row.kind === "member")).toEqual(members.slice(0, 3))
    expect(client.store.rows.filter((row) => row.kind === "user" && Number(row.id) >= 200)).toHaveLength(3)
    // What is stored is read back.
    expect(parseBootSnapshot(capture.text)).toHaveProperty("snapshot")

    const tight = captureBootSnapshot(session, { ...options, budget: capture.text.length - 1 })!
    expect(tight.dropped).toEqual(["beside"])
    expect(tight.snapshot.chat).toBeDefined()
    expect(tight.snapshot.client.store.rows.some((row) => row.kind === "member")).toBe(false)
  })

  it("keeps what the chat shows of its agents, and lets it go before the messages", async () => {
    const { session, lease, core, time } = await running(account())
    const shown = lease.model.showBeside({ kind: "chatAgents", chatId: cid(1) })
    core.endpoint.patch({ rows: [], lists: [], resources: [{ sub: shown.sub, value: { kind: "chatAgents", agents: [{ botUserId: uid(2), settings: true, output: true }] } }] })
    time.frame()
    const capture = captureBootSnapshot(session, options)!
    expect(capture.snapshot.client.queries.map((entry) => entry.query.kind)).toEqual(["me", "sidebar", "chatWindow", "chatAgents"])
    const tight = captureBootSnapshot(session, { ...options, budget: capture.text.length - 1 })!
    expect(tight.dropped).toEqual(["beside"])
    expect(tight.snapshot.chat).toBeDefined()
    expect(tight.snapshot.client.queries.map((entry) => entry.query.kind)).toEqual(["me", "sidebar", "chatWindow"])
  })

  it("brings back a voice message's waveform and a photo's preview as the bytes they were", async () => {
    const data = account()
    const waveform = Uint8Array.from({ length: 300 }, (_, index) => index % 256)
    const stripped = new Uint8Array([1, 40, 30, 255, 0])
    const media = [
      { kind: "voice", voice: { id: "3", durationMs: 4000, waveform } },
      { kind: "photo", photo: { id: "9", sizes: [], stripped } },
    ]
    const window = data.window.map((row, index) => (media[index] ? { ...row, media: media[index] } : row)) as typeof data.window
    const { session } = await running({ ...data, window })
    const read = parseBootSnapshot(captureBootSnapshot(session, options)!.text)
    if (!("snapshot" in read)) throw new Error(read.problem)
    const rows = read.snapshot.client.store.rows.filter((row) => row.kind === "message" && row.media)
    expect(rows).toEqual(window.slice(0, 2))
    expect(rows[0]).toMatchObject({ media: { voice: { waveform: expect.any(Uint8Array) as Uint8Array } } })
  })

  it("leaves the chat out while its window has not loaded", async () => {
    const time = manualTime()
    const core = coreHarness(time)
    const session = new AccountSession({ userId: uid(7), token: "t7", clock: time, connect: () => core.connection })
    session.workspace.open({ kind: "chat", chatId: cid(1) })
    session.openChat(cid(1))
    const capture = captureBootSnapshot(session, options)!
    expect(capture.snapshot.chat).toBeUndefined()
    expect(capture.snapshot.client.queries.map((entry) => entry.query.kind)).toEqual(["me", "sidebar"])
  })
})
