import type { ChatRow, DialogRow, UserRow } from "@inline/core-protocol"
import { memberRowId, rowKey } from "@inline/core-protocol"
import { chatId as toChatId, spaceId as toSpaceId, userId as toUserId, type DialogID, type MessageID, type UserID } from "@inline/ids"
import { computed, effect, signal, type ReadSignal } from "@inline/reactive"
import { IntentTracker } from "@inline/view/features"
import { afterEach, describe, expect, it } from "vitest"
import { createChatInfoModel, WAITING_TEXT, type ChatInfoModel, type ChatInfoModelOptions, type ControlId } from "./chat-info-model"
import { testHarness, type IntentMode, type TestHarness } from "./testing"

const uid = (n: number) => toUserId(String(n))
const cid = (n: number) => toChatId(String(n))
const space = toSpaceId("7")
const me = uid(1)

const users: UserRow[] = [
  { kind: "user", id: me, firstName: "Mo" },
  { kind: "user", id: uid(2), firstName: "Ada", lastName: "Lovelace", username: "ada" },
  { kind: "user", id: uid(3), firstName: "Helper", bot: true },
]
const thread: ChatRow = { kind: "chat", id: cid(10), title: "Launch plan", emoji: "🚀", spaceId: space }
const direct: ChatRow = { kind: "chat", id: cid(20), peerUserId: uid(2) }
const botChat: ChatRow = { kind: "chat", id: cid(30), peerUserId: uid(3) }
const dialogOf = (chat: ChatRow, extra: Partial<DialogRow> = {}): DialogRow => ({
  kind: "dialog",
  id: `d${chat.id}` as DialogID,
  chatId: chat.id,
  pinned: false,
  archived: false,
  open: true,
  unreadCount: 0,
  unreadMark: false,
  ...extra,
})

let h: TestHarness | undefined
let model: ChatInfoModel | undefined
let tracker: IntentTracker | undefined
afterEach(() => {
  model?.dispose()
  tracker?.dispose()
  h?.dispose()
  model = undefined
  tracker = undefined
  h = undefined
})

const setup = async (chat: ChatRow = thread, extra: { offline?: ReadSignal<boolean>; opened?: UserID[]; options?: Partial<ChatInfoModelOptions> } = {}) => {
  h = testHarness({ me })
  h.core.setUsers(users)
  for (const row of [thread, direct, botChat]) {
    h.core.setChat(row)
    h.core.setDialog(dialogOf(row))
  }
  h.core.setParticipants(thread.id, [me, uid(2), uid(3)])
  // The dialog arrives with the sidebar in the app.
  h.client.subscribe({ kind: "sidebar", mode: "all" })
  const dialogKey = rowKey("dialog", `d${chat.id}`)
  const sidebarDialog = computed(() => h!.client.store.rowByKey(dialogKey).get() as DialogRow | undefined)
  tracker = new IntentTracker({ core: h.core.endpoint, store: h.client.store })
  model = createChatInfoModel({
    client: h.client,
    chatId: chat.id,
    viewerId: me,
    dialog: sidebarDialog,
    intents: tracker,
    ...(extra.offline ? { offline: extra.offline } : {}),
    onOpenProfile: (id) => extra.opened?.push(id),
    clock: h.time,
    ...extra.options,
  })
  const stop = effect(() => {
    model!.header.get()
    model!.actions.get()
    model!.place.get()
    model!.participants.ids.get()
    model!.tabs.get()
  })
  await h.flush()
  return { t: h, m: model, stop }
}

/** Run a control under an intent mode and collect the states it went through. */
const watchControl = (m: ChatInfoModel, id: ControlId) => {
  const seen: string[] = []
  const stop = effect(() => {
    const state = m.control(id).get()
    seen.push(state.kind === "failed" || state.kind === "uncertain" ? `${state.kind}:${state.notice.kind}` : state.kind)
  })
  return { seen, stop }
}

describe("chat info: header and tabs", () => {
  it("shows a thread's title, kind, member count and ID, with the Mac's tabs and Edit last", async () => {
    const { m, stop } = await setup()
    expect(m.header.peek()).toEqual({
      title: "Launch plan",
      kindLabel: "Private thread",
      countText: "3 members",
      avatar: { kind: "chat", chatId: thread.id, emoji: "🚀" },
    })
    expect(m.tabs.peek().map((tab) => tab.id)).toEqual(["participants", "threads", "media", "files", "voice", "links", "edit"])
    expect(m.tabsController.selectedId.peek()).toBe("participants")
    stop()
  })

  it("says its count is pending until this device answers, so the line under the title appears whole", async () => {
    const { t, stop } = await setup()
    model!.dispose()
    const seen: unknown[] = []
    model = createChatInfoModel({
      client: t.client,
      chatId: thread.id,
      viewerId: me,
      dialog: signal<DialogRow | undefined>(undefined),
      intents: tracker!,
      onOpenProfile: () => {},
      clock: t.time,
    })
    const watch = effect(() => {
      const { countPending, countText } = model!.header.get()
      seen.push([countPending ?? false, countText])
    })
    await t.flush()
    expect(seen).toEqual([
      [true, undefined],
      [false, "3 members"],
    ])
    watch()
    stop()
  })

  it("says when the chat's messages auto-delete", async () => {
    const { t, m, stop } = await setup(direct)
    t.core.setChat({ ...direct, autoDeletePeriod: 604_800 })
    await t.flush()
    expect(m.header.peek().autoDelete).toBe("Messages auto-delete after 1 week")
    stop()
  })

  it("shows a direct message with the peer's name and no participants tab, and a bot as a bot", async () => {
    const { m, stop } = await setup(direct)
    expect(m.header.peek()).toMatchObject({ title: "Ada Lovelace", kindLabel: "Direct message", person: { username: "@ada" }, avatar: { kind: "user", userId: uid(2) } })
    expect(m.header.peek().countText).toBeUndefined()
    expect(m.header.peek().autoDelete).toBeUndefined()
    // The Mac's tabs for a direct message: no Participants, and nothing of its own to edit.
    expect(m.tabs.peek().map((tab) => tab.id)).toEqual(["threads", "media", "files", "voice", "links"])
    expect(m.tabsController.selectedId.peek()).toBe("threads")
    stop()
    model!.dispose()
    model = createChatInfoModel({ client: h!.client, chatId: botChat.id, viewerId: me, dialog: signal(undefined), onOpenProfile: () => {}, clock: h!.time })
    const stop2 = effect(() => void model!.header.get())
    await h!.flush()
    expect(model.header.peek().kindLabel).toBe("Bot")
    stop2()
  })

  it("reports tab changes as destination tabs", async () => {
    const tabs: string[] = []
    h = testHarness({ me })
    h.core.setUsers(users)
    h.core.setChat(thread)
    h.client.subscribe({ kind: "chat", chatId: thread.id })
    await h.flush()
    model = createChatInfoModel({
      client: h.client,
      chatId: thread.id,
      viewerId: me,
      dialog: signal(undefined),
      tab: "media",
      onTabChange: (tab) => tabs.push(tab),
      onOpenProfile: () => {},
      clock: h.time,
    })
    expect(model.tabsController.selectedId.peek()).toBe("media")
    model.tabsController.select("edit")
    model.tabsController.select("participants")
    model.tabsController.select("links")
    expect(tabs).toEqual(["edit", "participants", "links"])
  })
})

describe("chat info: participants", () => {
  it("opens a person's profile from the list, by Enter or click", async () => {
    const opened: UserID[] = []
    const { m, stop } = await setup(thread, { opened })
    const items = m.list.items.peek()
    expect(items.map((item) => item.label)).toEqual(["Mo", "Ada Lovelace", "Helper"])
    const ada = rowKey("member", memberRowId({ chatId: thread.id }, uid(2)))
    m.list.setActive(ada)
    expect(m.list.handleKeyDown({ key: "Enter", shiftKey: false, altKey: false, ctrlKey: false, metaKey: false })).toBe(true)
    expect(opened).toEqual([uid(2)])
    m.list.handleKeyDown({ key: "ArrowDown", shiftKey: false, altKey: false, ctrlKey: false, metaKey: false })
    expect(m.list.activeId.peek()).toBe(rowKey("member", memberRowId({ chatId: thread.id }, uid(3))))
    stop()
  })
})

describe("chat info: the row of buttons", () => {
  const labels = (m: ChatInfoModel) => m.actions.peek().map((action) => action.label)
  const word = (m: ChatInfoModel, id: string) => m.actions.peek().find((action) => action.id === id)

  it("has the Mac's buttons in its order, for a thread, a person, and the viewer's own chat", async () => {
    const { t, m, stop } = await setup()
    expect(labels(m)).toEqual(["Open", "Mute", "Follow", "Add"])
    // Only who may add people sees Add.
    t.core.setChat({ ...thread, isPublic: true })
    await t.flush()
    expect(labels(m)).toEqual(["Open", "Mute", "Follow"])
    stop()
    m.dispose()
    t.dispose()
    // Nothing to follow in a direct chat.
    const person = await setup(direct)
    expect(labels(person.m)).toEqual(["Message", "Mute"])
    person.stop()
    person.m.dispose()
    person.t.dispose()
    const own = await setup({ kind: "chat", id: cid(40), peerUserId: me })
    own.t.core.setChat({ kind: "chat", id: cid(40), peerUserId: me })
    own.t.client.subscribe({ kind: "chat", chatId: cid(40) })
    await own.t.flush()
    expect(labels(own.m)).toEqual(["Message"])
    own.stop()
  })

  it("offers Search in place of Open over the chat it was opened from, and Add opens the picker on the members", async () => {
    const calls: string[] = []
    const over = signal(true)
    const { m, stop } = await setup(thread, {
      options: { overOwnChat: over, onSearch: () => calls.push("search"), onOpenChat: () => calls.push("open"), tab: "media" },
    })
    expect(labels(m)[0]).toBe("Search")
    m.runAction("search")
    over.set(false)
    expect(labels(m)[0]).toBe("Open")
    m.runAction("open")
    expect(calls).toEqual(["search", "open"])
    m.runAction("add")
    expect(m.tabsController.selectedId.peek()).toBe("participants")
    expect(m.addPeople.isOpen.peek()).toBe(true)
    stop()
  })

  it("says in the Mute menu that a reply thread's Default is the parent chat's setting", async () => {
    const { t, m, stop } = await setup(thread)
    const details = () => {
      m.notificationMenu.openAt({ x: 0, y: 0, width: 0, height: 0 })
      return m.notificationMenu.menu.entries.peek().map((entry) => ("detail" in entry ? entry.detail : undefined))
    }
    expect(details()).toEqual([undefined, undefined, undefined, undefined])
    m.notificationMenu.menu.close()
    t.core.setChat({ ...thread, parentChatId: toChatId("99") })
    await t.flush()
    expect(details()).toEqual(["Same as the parent chat", undefined, undefined, undefined])
    stop()
  })

  it("mutes with a click and goes back to the account's choice with the next, also from the menu's choices", async () => {
    const { t, m, stop } = await setup()
    m.runAction("notifications")
    // In the same task.
    expect(word(m, "notifications")).toMatchObject({ label: "Unmute", highlighted: true })
    await t.flush()
    m.runAction("notifications")
    await t.flush()
    expect(word(m, "notifications")).toMatchObject({ label: "Mute", highlighted: false })
    const items = () => m.notificationMenu.menu.entries.peek()
    m.notificationMenu.openAt({ x: 0, y: 0, width: 0, height: 0 })
    expect(items().map((item) => [item.type === "radio" && item.label, item.type === "radio" && item.checked])).toEqual([
      ["Default", true],
      ["All Messages", false],
      ["Mentions", false],
      ["None", false],
    ])
    const mentions = items()[2]!
    if (mentions.type === "radio") mentions.onSelect?.()
    await t.flush()
    expect(word(m, "notifications")).toMatchObject({ label: "Mute", detail: "Mentions" })
    expect(t.core.intents.map((entry) => entry.intent)).toEqual([
      { kind: "setDialogNotifications", chatId: thread.id, mode: "none" },
      { kind: "setDialogNotifications", chatId: thread.id, mode: "default" },
      { kind: "setDialogNotifications", chatId: thread.id, mode: "mentions" },
    ])
    expect(m.control("notifications").peek()).toEqual({ kind: "idle" })
    stop()
  })

  it("says Unmute when the account's own choice is none, and turns this chat on", async () => {
    const { t, m, stop } = await setup()
    t.core.setAccountNotifications("none")
    await t.flush()
    expect(word(m, "notifications")).toMatchObject({ label: "Unmute" })
    m.runAction("notifications")
    expect(t.core.intentsOf("setDialogNotifications")).toEqual([{ kind: "setDialogNotifications", chatId: thread.id, mode: "all" }])
    expect(word(m, "notifications")).toMatchObject({ label: "Mute" })
    stop()
  })

  it.each<[IntentMode, string[], boolean]>([
    ["confirm", ["idle", "pending", "idle"], true],
    ["storageFull", ["idle", "pending", "failed:storageFull"], false],
    ["reject", ["idle", "pending", "failed:refused"], false],
    ["unavailable", ["idle", "pending", "failed:unavailable"], false],
    ["offline", ["idle", "pending", "failed:offline"], false],
    ["uncertain", ["idle", "pending", "uncertain:uncertain"], true],
  ])("follows, and maps a %s outcome", async (mode, states, after) => {
    const { t, m, stop } = await setup()
    const control = watchControl(m, "follow")
    t.core.intentMode = mode
    m.runAction("follow")
    expect(word(m, "follow")).toMatchObject({ label: "Following", on: true })
    await t.flush()
    expect(control.seen).toEqual(states)
    expect(word(m, "follow")?.on).toBe(after)
    if (after && mode === "confirm") {
      m.runAction("follow")
      expect(t.core.intentsOf("setDialogFollow").map((intent) => intent.mode)).toEqual(["following", "unfollowed"])
    }
    control.stop()
    stop()
  })

  it("says plainly that a change made offline waits to sync, then clears when confirmed", async () => {
    const offline = signal(true)
    const { t, m, stop } = await setup(thread, { offline })
    const control = watchControl(m, "notifications")
    t.core.intentMode = "hold"
    m.runAction("notifications")
    await t.flush()
    expect(m.control("notifications").peek()).toEqual({ kind: "waiting", text: WAITING_TEXT })
    expect(word(m, "notifications")?.label).toBe("Unmute")
    offline.set(false)
    t.core.settleHeld("confirmed")
    await t.flush()
    expect(control.seen).toEqual(["idle", "pending", "waiting", "idle"])
    control.stop()
    stop()
  })

  it("shows the server's late refusal and lets the user dismiss it", async () => {
    const { t, m, stop } = await setup()
    t.core.intentMode = "hold"
    m.runAction("follow")
    await t.flush()
    expect(m.control("follow").peek()).toEqual({ kind: "pending" })
    t.core.settleHeld("rejected", "server")
    await t.flush()
    const state = m.control("follow").peek()
    expect(state.kind === "failed" && state.notice.title).toBe("Couldn't follow the thread")
    m.dismiss("follow")
    expect(m.control("follow").peek()).toEqual({ kind: "idle" })
    stop()
  })

  it("does nothing without a dialog row, and disables what needs one", async () => {
    h = testHarness({ me })
    h.core.setChat(thread)
    model = createChatInfoModel({ client: h.client, chatId: thread.id, viewerId: me, dialog: signal(undefined), onOpenProfile: () => {}, clock: h.time })
    const stop = effect(() => void model!.actions.get())
    h.client.subscribe({ kind: "chat", chatId: thread.id })
    await h.flush()
    model.runAction("notifications")
    model.runAction("follow")
    expect(h.core.intents).toEqual([])
    expect(model.actions.peek().map((action) => !!action.disabled)).toEqual([false, true, true, false])
    stop()
  })
})

describe("chat info: where a thread lives", () => {
  it("names the space and the chat it was started from, and opens them", async () => {
    const opened: unknown[] = []
    const { t, m, stop } = await setup(thread, {
      options: { onOpenSpace: (id) => opened.push(id), onOpenParent: (...at) => opened.push(at) },
    })
    t.client.subscribe({ kind: "spaces" })
    t.core.setSpaces([{ kind: "space", id: space, name: "Harbor" }])
    await t.flush()
    expect(m.place.peek()).toEqual({ space: { id: space, name: "Harbor" } })
    // The other chat is not on the device yet.
    t.core.setChat({ ...thread, parentChatId: cid(50), parentMessageId: "9" as MessageID })
    await t.flush()
    expect(m.place.peek()?.parent).toEqual({ chatId: cid(50), messageId: "9", title: "Parent thread" })
    t.core.setChat({ kind: "chat", id: cid(50), title: "General" })
    t.client.subscribe({ kind: "chat", chatId: cid(50) })
    await t.flush()
    expect(m.place.peek()?.parent?.title).toBe("General")
    m.openSpace(space)
    m.openParent()
    expect(opened).toEqual([space, [cid(50), "9"]])
    stop()
  })

  it("is nothing for a direct chat", async () => {
    const { m, stop } = await setup(direct)
    expect(m.place.peek()).toBeUndefined()
    stop()
  })
})
