// @vitest-environment happy-dom
/** The title strip's and the pinned bar's menus: what they offer for which chat, and what choosing does. */
import type { ChatRow, DialogRow, IntentResult, QueryDescriptor, TxId } from "@inline/core-protocol"
import { chatId as toChatId, spaceId as toSpaceId, userId as toUserId, type DialogID, type MessageID } from "@inline/ids"
import { computed, signal, type ReadSignal } from "@inline/reactive"
import type { MenuEntry } from "@inline/ui"
import { AccountSession } from "@inline/view/features"
import { afterEach, describe, expect, it, vi } from "vitest"
import { testHarness, type TestHarness } from "../chat-info/testing"
import { ChatMenus, pinnedEntries, pinnedListEntries, type ChatMenuActions } from "./chat-menus"

const me = toUserId("1")
const other = toUserId("2")
const chatId = toChatId("100")
const spaceId = toSpaceId("9")

let h: TestHarness | undefined
afterEach(() => {
  h?.dispose()
  h = undefined
})

const setup = async (chat: Partial<ChatRow>, actions: Partial<ChatMenuActions> = {}, dialog?: ReadSignal<DialogRow | undefined>) => {
  h = testHarness({ me })
  const t = h
  t.core.setChat({ kind: "chat", id: chatId, title: "Launch", ...chat })
  t.client.subscribe({ kind: "chat", chatId })
  const session = new AccountSession({
    userId: me,
    token: "t",
    connect: () => ({ core: t.core.endpoint, client: t.client, close: () => {} }),
    clock: t.time,
  })
  await t.flush()
  const send = vi.fn(() => Promise.resolve({ status: "accepted" }))
  const menus = new ChatMenus({
    session,
    chat: { chatId, send: send as never },
    dialog: dialog ?? session.dialogFor(chatId),
    actions: { onOpenPeople: () => {}, ask: () => {}, ...actions },
  })
  return { t, session, menus, send }
}

const labels = (entries: readonly MenuEntry[]) => entries.map((entry) => (entry.type === "separator" ? "-" : entry.label))
const asked = (t: TestHarness, kind: QueryDescriptor["kind"]) =>
  t.core.scripted.posted.filter((command) => command.kind === "subscribe" && command.query.kind === kind).length

describe("the agent's row", () => {
  it("is shown and hidden from the menu, where there is an agent for it", async () => {
    const { session, t } = await setup({})
    const offered = signal(false)
    const shown = signal(true)
    const menus = new ChatMenus({
      session,
      chat: { chatId, send: vi.fn() as never },
      dialog: session.dialogFor(chatId),
      actions: { onOpenPeople: () => {}, ask: () => {} },
      agentControls: { offered, shown, set: (on) => shown.set(on) },
    })
    expect(labels(menus.more())).not.toContain("Show Agent Controls")
    offered.set(true)
    const item = () => menus.more().find((entry) => entry.type === "checkbox" && entry.id === "agentControls") as Extract<MenuEntry, { type: "checkbox" }>
    expect(item().checked).toBe(true)
    item().onCheckedChange?.(false)
    expect(item().checked).toBe(false)
    menus.dispose()
    await t.flush()
  })
})

describe("the chat's menu", () => {
  it("offers a direct chat its everyday items and Delete History", async () => {
    const { menus } = await setup({ peerUserId: other }, { copy: () => {}, translation: { enabled: signal(true), setEnabled: vi.fn() } })
    expect(labels(menus.more())).toEqual([
      "Chat Info",
      "-",
      "Nudge",
      "Urgent Nudge…",
      "-",
      "Copy Link",
      "Copy Chat ID",
      "-",
      "Pin",
      "Mark as Unread",
      "Archive",
      "-",
      "Translate Messages",
      "-",
      "Auto-Delete",
      "Delete History…",
    ])
    expect(menus.more().find((entry) => entry.type === "checkbox")).toMatchObject({ checked: true })
  })

  it("has the bell's menu where the strip has no room for the bell", async () => {
    const { menus, send, t } = await setup({ createdBy: other, spaceId, isPublic: false })
    const entry = menus.more({ notifications: true })[1]!
    expect(entry).toMatchObject({ type: "submenu", label: "Notifications" })
    const modes = entry.type === "submenu" && typeof entry.items === "function" ? entry.items() : []
    expect(labels(modes)).toEqual(["Default", "All Messages", "Mentions", "None"])
    const none = modes.at(-1)!
    if (none.type === "radio") none.onSelect?.()
    await t.flush()
    expect(JSON.stringify([...send.mock.calls, ...t.core.scripted.posted])).toContain('"mode":"none"')
  })

  it("has no Chat Info and no nudges in Chat Info's own title strip", async () => {
    const { session } = await setup({ peerUserId: other })
    const menus = new ChatMenus({ session, chat: { chatId }, dialog: session.dialogFor(chatId), actions: { ask: () => {}, copy: () => {} } })
    expect(labels(menus.more()).slice(0, 4)).toEqual(["Copy Link", "Copy Chat ID", "-", "Pin"])
    menus.dispose()
  })

  it("leaves out what the viewer may not do, and says how to get out of a thread", async () => {
    const { menus } = await setup({ createdBy: other, spaceId, isPublic: false })
    expect(labels(menus.more())).toEqual(["Chat Info", "-", "Rename Chat…", "-", "Pin", "Mark as Unread", "Archive", "-", "Leave Chat…"])
  })

  it("says that a reply thread's Default is the parent chat's setting, and nothing of the sort elsewhere", async () => {
    const details = (menus: ChatMenus) => menus.notifications().map((entry) => ("detail" in entry ? entry.detail : undefined))
    const top = await setup({ createdBy: other, spaceId })
    expect(details(top.menus)).toEqual([undefined, undefined, undefined, undefined])
    top.t.dispose()
    const reply = await setup({ createdBy: other, spaceId, parentChatId: toChatId("99"), parentMessageId: "3" as MessageID })
    expect(details(reply.menus)).toEqual(["Same as the parent chat", undefined, undefined, undefined])
  })

  it("renames, moves, pins and keeps a chat", async () => {
    const row: DialogRow = { kind: "dialog", id: "100" as DialogID, chatId, pinned: false, archived: false, open: true, unreadCount: 0, unreadMark: false }
    const dialog = signal<DialogRow | undefined>(row)
    const { t, session, menus } = await setup({ createdBy: me }, {}, dialog)
    const renameThread = vi.fn()
    session.attachActions({ renameThread })
    const choose = (label: string) => {
      menus.more().forEach((entry) => entry.type === "item" && entry.label === label && entry.onSelect?.())
      return t.core.scripted.commands("intent").at(-1)?.intent
    }
    const place = () => labels(menus.more()).slice(2, labels(menus.more()).indexOf("-", 2))
    expect(place()).toEqual(["Rename Chat…", "Move to Space…"])
    choose("Rename Chat…")
    expect(renameThread).toHaveBeenCalledWith(chatId)
    choose("Move to Space…")
    expect(session.workspace.focusedDestination.peek()).toEqual({ kind: "chatInfo", chatId, tab: "edit" })
    // From Chat Info's own menu it is a change of its tab, not one more page.
    session.workspace.replace({ kind: "chatInfo", chatId, tab: "media" })
    const pages = session.workspace.panes.peek()[0]!.entries.length
    choose("Move to Space…")
    expect(session.workspace.focusedDestination.peek()).toEqual({ kind: "chatInfo", chatId, tab: "edit" })
    expect(session.workspace.panes.peek()[0]!.entries).toHaveLength(pages)
    expect(choose("Pin")).toEqual({ kind: "setDialogPinned", chatId, pinned: true })

    dialog.set({ ...row, open: false })
    expect(place()).toEqual(["Rename Chat…", "Move to Space…", "Keep in Sidebar"])
    expect(choose("Keep in Sidebar")).toEqual({ kind: "setDialogOpen", chatId, open: true })
    // Pinned chats are in the sidebar.
    dialog.set({ ...row, open: false, pinned: true })
    expect(place()).toEqual(["Rename Chat…", "Move to Space…"])
    expect(choose("Unpin")).toEqual({ kind: "setDialogPinned", chatId, pinned: false })
    t.core.setChat({ kind: "chat", id: chatId, title: "Launch", createdBy: me, spaceId })
    await t.flush()
    expect(place()).toEqual(["Rename Chat…", "Move Out of Space…"])
  })

  it("has the viewer's role before the menu opens when the pointer came near first", async () => {
    const { t, menus } = await setup({ createdBy: me, spaceId })
    menus.followRole()
    menus.more()
    expect(asked(t, "spaceMembers")).toBe(1)
  })

  it("nudges a person at once, and urgently after asking; never a bot", async () => {
    const ask = vi.fn<ChatMenuActions["ask"]>()
    const { t, menus, send } = await setup({ peerUserId: other }, { ask })
    const choose = (id: string) => {
      const entry = menus.more().find((item) => item.id === id)
      if (entry?.type !== "item") throw new Error(`no ${id}`)
      entry.onSelect?.()
    }
    choose("nudge")
    expect(send).toHaveBeenLastCalledWith("👋", undefined, undefined, { nudge: true })
    // One at a time.
    expect(menus.nudges().every((entry) => entry.type === "item" && entry.disabled)).toBe(true)
    choose("nudge")
    expect(send).toHaveBeenCalledTimes(1)
    await vi.waitFor(() => expect(menus.nudge!.sending.peek()).toBe(false))
    choose("urgentNudge")
    expect(send).toHaveBeenCalledTimes(1)
    expect(ask.mock.calls[0]![0]).toMatchObject({ title: "Send an Urgent Nudge?", confirmLabel: "Send Urgent Nudge" })
    ask.mock.calls[0]![0].run()
    expect(send).toHaveBeenLastCalledWith("🚨", undefined, undefined, { nudge: true })
    t.core.setUser({ kind: "user", id: other, firstName: "Codex", bot: true })
    t.client.subscribe({ kind: "user", userId: other })
    await t.flush()
    expect(menus.nudges()).toEqual([])
  })

  it("copies a thread as Markdown, saying when older messages were left out, and says why it could not", async () => {
    const toasts: string[] = []
    const texts: (string | undefined)[] = []
    const copy = { copy: () => {}, toast: (toast: { title: string }) => void toasts.push(toast.title) }
    const copyLater = async (text: Promise<string>) => {
      texts.push(await text.catch(() => undefined))
      return texts.at(-1) !== undefined
    }
    expect(labels((await setup({ peerUserId: other }, { ...copy, copyLater })).menus.more())).not.toContain("Copy Markdown")
    h!.dispose()

    const { t, session, menus } = await setup({}, { ...copy, copyLater })
    const notices: string[] = []
    session.attachActions({ notify: (notice) => notices.push(notice.title) })
    const result = vi.spyOn(session.client, "intent")
    const answer = (outcome: Partial<IntentResult>) =>
      result.mockImplementationOnce(() => Object.assign(Promise.resolve({ tx: "t", status: "confirmed", ...outcome } as IntentResult), { tx: "t" as TxId }))
    const choose = async () => {
      const item = menus.more().find((entry) => entry.type === "item" && entry.id === "markdown")
      if (item?.type === "item") item.onSelect?.()
      await t.flush()
      await t.flush()
    }
    answer({ transcript: { markdown: "# Launch", messageCount: 3, hasMore: false } })
    await choose()
    answer({ transcript: { markdown: "# Launch, late", messageCount: 500, hasMore: true } })
    await choose()
    answer({ status: "rejected", reason: "offline" })
    await choose()
    answer({ status: "uncertain" })
    await choose()
    expect(texts).toEqual(["# Launch", "# Launch, late", undefined, undefined])
    expect(toasts).toEqual(["Copied as Markdown", "Copied the latest 500 messages as Markdown", "Failed to copy the thread"])
    expect(notices).toEqual(["You're offline"])
  })

  it("asks once for the viewer's role in the space, with the first menu, and lets it go with the strip", async () => {
    const { t, menus } = await setup({ createdBy: me, spaceId })
    expect(asked(t, "spaceMembers")).toBe(0)
    // The menu keeps its entries in a computed.
    const entries = computed(() => menus.more())
    entries.get()
    menus.more()
    expect(asked(t, "spaceMembers")).toBe(1)
    const before = t.core.scripted.posted.length
    menus.dispose()
    expect(t.core.scripted.posted.slice(before).map((command) => command.kind)).toEqual(["unsubscribe"])
  })
})

describe("the pinned bar's menu", () => {
  const id = (n: number) => String(n) as MessageID

  it("goes to its pin and unpins it, or all of them after asking", () => {
    const actions = { onOpen: vi.fn(), unpin: vi.fn(), ask: vi.fn() }
    expect(pinnedEntries({ messageIds: [], shown: undefined }, actions)).toEqual([])
    expect(labels(pinnedEntries({ messageIds: [id(1)], shown: id(1) }, actions))).toEqual(["Go to Message", "Unpin"])
    const entries = pinnedEntries({ messageIds: [id(1), id(2)], shown: id(2) }, actions)
    expect(labels(entries)).toEqual(["Go to Message", "Unpin", "Unpin All 2 Messages…"])
    const choose = (label: string) => entries.forEach((entry) => entry.type === "item" && entry.label === label && entry.onSelect?.())
    choose("Unpin")
    expect(actions.unpin).toHaveBeenCalledWith([id(2)])
    choose("Unpin All 2 Messages…")
    expect(actions.unpin).toHaveBeenCalledTimes(1)
    actions.ask.mock.calls[0]![0].run()
    expect(actions.unpin).toHaveBeenLastCalledWith([id(1), id(2)])
  })
  it("lists every pin, the newest first, in its button's menu", () => {
    const actions = { onOpen: vi.fn(), unpin: vi.fn(), ask: vi.fn() }
    const texts: Record<string, string> = { "1": "Ada: Agenda", "3": "Mo: Press kit" }
    const entries = pinnedListEntries({ messageIds: [id(1), id(2), id(3)], shown: id(2) }, (messageId) => texts[messageId], actions)
    expect(labels(entries)).toEqual(["Mo: Press kit", "Pinned message unavailable", "Ada: Agenda", "-", "Unpin", "Unpin All 3 Messages…"])
    expect(entries.map((entry) => entry.type === "radio" && entry.checked)).toEqual([false, true, false, false, false, false])
    const [first] = entries
    if (first?.type === "radio") first.onSelect?.()
    expect(actions.onOpen).toHaveBeenCalledWith(id(3))
  })
})
