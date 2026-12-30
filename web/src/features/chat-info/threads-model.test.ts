import type { ChatRow, DialogRow, MessageRow, SpaceRow, UserRow } from "@inline/core-protocol"
import { chatId as toChatId, spaceId as toSpaceId, userId as toUserId, type ChatID, type DialogID, type MessageID } from "@inline/ids"
import { computed, effect } from "@inline/reactive"
import type { OpenIntent } from "@inline/view"
import { afterEach, describe, expect, it } from "vitest"
import { createChatInfoModel } from "./chat-info-model"
import { testHarness, type TestHarness } from "./testing"

const uid = (n: number) => toUserId(String(n))
const cid = (n: number) => toChatId(String(n))
const me = uid(1)
const northwind: SpaceRow = { kind: "space", id: toSpaceId("7"), name: "Northwind" }
const ada: UserRow = { kind: "user", id: uid(2), firstName: "Ada", lastName: "Lovelace" }

const parent: ChatRow = { kind: "chat", id: cid(10), title: "Launch", spaceId: northwind.id }
const direct: ChatRow = { kind: "chat", id: cid(20), peerUserId: ada.id }
const own: ChatRow = { kind: "chat", id: cid(21), peerUserId: me }

const last = (chat: ChatID, text: string): MessageRow => ({
  kind: "message",
  id: `${chat}:1` as MessageRow["id"],
  chatId: chat,
  messageId: "1" as MessageID,
  fromId: ada.id,
  date: 0,
  text,
  out: false,
  state: "sent",
})
const reply = (n: number, extra: Partial<ChatRow> = {}): ChatRow => ({
  kind: "chat",
  id: cid(n),
  parentChatId: parent.id,
  parentMessageId: "4" as MessageID,
  title: `Thread ${n}`,
  spaceId: northwind.id,
  lastMessageRowId: `${n}:1` as MessageRow["id"],
  dialogId: `d${n}` as DialogID,
  ...extra,
})
const dialog = (n: number, unreadCount: number): DialogRow => ({
  kind: "dialog",
  id: `d${n}` as DialogID,
  chatId: cid(n),
  pinned: false,
  archived: false,
  open: true,
  unreadCount,
  unreadMark: false,
})

let h: TestHarness | undefined
let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  h?.dispose()
  h = undefined
})

const setup = async (chat: ChatRow, onOpenThread?: (chatId: ChatID, intent: OpenIntent) => void) => {
  h = testHarness({ me })
  h.core.setUsers([{ kind: "user", id: me, firstName: "Mo" }, ada])
  h.core.setChat(chat)
  const model = createChatInfoModel({
    client: h.client,
    chatId: chat.id,
    viewerId: me,
    dialog: computed(() => undefined),
    onOpenProfile: () => {},
    clock: h.time,
    timeZone: "UTC",
    os: "mac",
    ...(onOpenThread ? { onOpenThread } : {}),
  })
  const threads = model.threadsTab()
  const stop = effect(() => {
    model.tabs.get()
    threads.footer.get()
    for (const id of threads.ids.get()) threads.item(id).get()
  })
  dispose = () => {
    stop()
    model.dispose()
  }
  await h.flush()
  return { model, threads, core: h.core, flush: () => h!.flush() }
}

describe("chat info: the Threads tab", () => {
  it("is of threads, people and bots, not of a reply thread nor of the chat with oneself", async () => {
    const tabs = async (chat: ChatRow) => {
      const { model } = await setup(chat)
      const ids = model.tabs.peek().map((tab) => tab.id)
      dispose?.()
      dispose = undefined
      return ids
    }
    expect(await tabs(parent)).toEqual(["participants", "threads", "media", "files", "voice", "links", "edit"])
    expect(await tabs(direct)).toEqual(["threads", "media", "files", "voice", "links"])
    expect(await tabs(reply(30))).not.toContain("threads")
    expect(await tabs(own)).not.toContain("threads")
  })

  it("has each thread's title, last message, time and unread count, in the core's order", async () => {
    const now = Math.floor(Date.now() / 1000)
    const { threads, core, flush } = await setup(parent)
    core.setRelatedThreads(parent.id, [reply(31, { lastActivityDate: now }), reply(30, { title: "", lastActivityDate: 1_763_400_000 })], {}, [
      last(cid(31), "On it"),
      last(cid(30), "Which one?"),
      dialog(31, 3),
      ada,
      northwind,
    ])
    await flush()
    const items = threads.ids.peek().map((key) => threads.item(key).peek())
    expect(items).toMatchObject([
      { chatId: "31", title: "Thread 31", detail: "Ada: On it", unread: 3, avatar: { reply: true } },
      { chatId: "30", title: "New thread", detail: "Ada: Which one?", timeText: "Nov 17, 2025", unread: 0 },
    ])
    expect(items[0]?.timeText).toMatch(/^\d{1,2}:\d{2}/)
    expect(threads.footer.peek()).toEqual({ kind: "end" })
  })

  it("names the space of a thread shared with a person", async () => {
    const { threads, core, flush } = await setup(direct)
    core.setRelatedThreads(direct.id, [reply(31)], {}, [last(cid(31), "On it"), northwind])
    await flush()
    expect(threads.item(threads.ids.peek()[0]!).peek()?.detail).toBe("Northwind · Ada: On it")
  })

  it("says there are none only when the server answered, and asks again after a failure", async () => {
    const { threads, core, flush } = await setup(parent)
    expect(threads.footer.peek()).toEqual({ kind: "pending" })
    core.setRelatedThreads(parent.id, [], { fetched: false, hasMore: true, loading: true })
    await flush()
    expect(threads.footer.peek()).toEqual({ kind: "loading", empty: true })
    core.setRelatedThreads(parent.id, [], { fetched: false, hasMore: true, failed: true })
    await flush()
    expect(threads.footer.peek()).toEqual({ kind: "failed" })
    threads.retry()
    await flush()
    expect(core.ensures).toMatchObject([{ query: { kind: "relatedThreads" }, range: "older" }])
    core.setRelatedThreads(parent.id, [])
    await flush()
    expect(threads.footer.peek()).toEqual({ kind: "empty", text: "No threads yet." })
  })

  it("opens a thread here, or with Command or the middle button in a tab, as the sidebar does", async () => {
    const opened: string[] = []
    const { model } = await setup(parent, (id, intent) => opened.push(`${id} ${intent}`))
    const click = { metaKey: false, ctrlKey: false, altKey: false, button: 0 }
    model.openThread(cid(31), click)
    model.openThread(cid(31), { ...click, metaKey: true })
    model.openThread(cid(31), { ...click, altKey: true })
    model.openThread(cid(31), { ...click, button: 1 })
    model.openThread(cid(31), { ...click, button: 2 })
    expect(opened).toEqual(["31 here", "31 newTab", "31 otherPane", "31 newTab"])
  })
})
