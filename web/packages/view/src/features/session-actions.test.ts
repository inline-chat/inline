import { describe, expect, it } from "vitest"
import type { FolderRow, Intent, IntentResult, MessageRow, RowKey } from "@inline/core-protocol"
import { rowKeyOf, sentMessageRowId } from "@inline/core-protocol"
import type { UserID } from "@inline/ids"
import { message } from "@inline/reactive/testing"
import type { OS } from "../commands/platform"
import { AccountSession } from "./account-session"
import { messageRowActions, sidebarChatActions, sidebarFolderActions, sidebarRowActions } from "./action-lists"
import type { ActionNotice } from "./intent-outcome"
import { messageCommandIds, type ActionHooks, type MessageTarget } from "./session-actions"
import {
  chatRow,
  cid,
  coreResource,
  dialogRow,
  harness,
  keys,
  mid,
  uid,
  upserts,
  windowResource,
} from "./test-support"

const me = uid(1)
const mac: OS = "mac"

const sendRow = (clientKey: string, state: MessageRow["state"]): MessageRow => ({
  kind: "message",
  id: sentMessageRowId(cid(5), clientKey),
  chatId: cid(5),
  clientKey,
  fromId: me,
  out: true,
  date: 1_800_000_000,
  text: `send ${clientKey}`,
  state,
})

// Messages of chat 5: someone else's, the viewer's (sent), one sending, one failed.
const theirs = message(5, 1, "from Ada", { fromId: uid(7) })
const own = message(5, 2, "from me", { fromId: me, out: true })
const sending = sendRow("80", "sending")
const failed = sendRow("81", "failed")

const setup = async (options: { platform?: OS } = {}) => {
  const h = harness()
  const session = new AccountSession({
    userId: me,
    token: "t",
    clock: h.time,
    residentChats: 1,
    platform: options.platform ?? mac,
    connect: () => h.connection(),
  })
  const coreSub = h.sub((query) => query.kind === "core")
  h.endpoint.patch({ resources: [{ sub: coreSub, value: coreResource() }] })
  const lease = session.openChat(cid(5))
  const windowSub = h.sub((query) => query.kind === "chatWindow")
  const rows = [theirs, own, sending, failed]
  h.endpoint.patch({
    rows: upserts(...rows, chatRow(5, { title: "Ops" })),
    lists: [{ sub: windowSub, op: "replace", keys: keys(...rows) }],
    resources: [{ sub: windowSub, value: windowResource() }],
  })
  await h.flush()
  const calls: { hook: string; target?: MessageTarget; value?: unknown }[] = []
  const notices: ActionNotice[] = []
  const hooks: ActionHooks = {
    reply: (target) => calls.push({ hook: "reply", target }),
    edit: (target) => calls.push({ hook: "edit", target }),
    copyText: (text, target) => calls.push({ hook: "copyText", target, value: text }),
    copyLink: (destination) => calls.push({ hook: "copyLink", value: destination }),
    openReactionPicker: (target, anchor, button) => calls.push({ hook: "react", target, value: { anchor, button } }),
    notify: (notice) => notices.push(notice),
  }
  const lastIntent = () => h.endpoint.commands("intent").at(-1)!
  return { ...h, session, lease, coreSub, windowSub, calls, notices, hooks, lastIntent }
}

const ids = (actions: readonly { id: string }[]) => actions.map((action) => action.id)

describe("message commands", () => {
  it("registers the message commands with the Mac's shortcuts, and none twice", async () => {
    const s = await setup()
    const registry = s.session.registry
    for (const id of Object.values(messageCommandIds)) expect(registry.get(id)?.scope).toBe("timeline")
    // Cmd+R reloads the page.
    expect(registry.get(messageCommandIds.reply)!.shortcutsFor(mac)).toEqual([])
    expect(registry.get(messageCommandIds.delete)!.shortcutsFor(mac)[0]).toMatchObject({ key: "Backspace", meta: true })
    for (const os of ["mac", "windows", "linux"] as const) expect(registry.conflicts(os)).toEqual([])
  })

  it("enables each command from the focused message and the hooks attached", async () => {
    const s = await setup()
    const registry = s.session.registry
    const enabled = () =>
      Object.fromEntries(Object.entries(messageCommandIds).map(([name, id]) => [name, registry.isEnabled(id)]))
    const none = { reply: false, edit: false, addReaction: false, ack: false, copyLink: false, copyText: false, resend: false, cancel: false, delete: false }
    expect(enabled()).toEqual(none)

    // No hooks: only what the chat model does itself.
    s.session.actions.setFocused(own.id)
    expect(enabled()).toEqual({ ...none, ack: true, delete: true })

    const detach = s.session.attachActions(s.hooks)
    expect(enabled()).toEqual({ ...none, reply: true, edit: true, addReaction: true, ack: true, copyLink: true, copyText: true, delete: true })
    s.session.actions.setFocused(theirs.id)
    expect(enabled()).toEqual({ ...none, reply: true, addReaction: true, ack: true, copyLink: true, copyText: true, delete: true })
    s.session.actions.setFocused(sending.id)
    expect(enabled()).toEqual({ ...none, copyText: true, cancel: true, delete: true })
    s.session.actions.setFocused(failed.id)
    expect(enabled()).toEqual({ ...none, copyText: true, resend: true, delete: true })
    s.session.actions.setFocused(undefined)
    expect(enabled()).toEqual(none)
    detach()
  })

  it("Copy Text's shortcut leaves a text selection to the browser", async () => {
    const s = await setup()
    let selected = true
    s.session.attachActions({ ...s.hooks, isTextSelected: () => selected })
    s.session.actions.setFocused(own.id)
    expect(s.session.registry.isEnabled(messageCommandIds.copyText)).toBe(false)
    selected = false
    expect(s.session.registry.run(messageCommandIds.copyText)).toBe(true)
    expect(s.calls.at(-1)).toMatchObject({ hook: "copyText", value: "from me" })
  })

  it("offers what is selected in the message first, with the shortcut that then copies it", async () => {
    const s = await setup()
    let copies = 0
    const copyItems = () =>
      messageRowActions(s.session.actions, own.id).flatMap(({ id, label, shortcut }) => (id.startsWith("copy") && id !== "copyLink" ? [[label, shortcut !== undefined]] : []))
    s.session.attachActions(s.hooks)
    expect(copyItems()).toEqual([["Copy Text", true]])
    s.session.attachActions({ ...s.hooks, selection: () => ({ text: "me", copy: () => copies++ }) })
    expect(copyItems()).toEqual([["Copy Selected Text", true], ["Copy Text", false]])
    const [first] = messageRowActions(s.session.actions, own.id)
    first!.run({ rowId: own.id, via: "menu" })
    expect(copies).toBe(1)
  })

  it("runs the focused message's command: delete posts the intent, reply calls the view", async () => {
    const s = await setup()
    s.session.attachActions(s.hooks)
    s.session.actions.setFocused(own.id)
    s.session.registry.run(messageCommandIds.reply)
    expect(s.calls.at(-1)).toMatchObject({ hook: "reply", target: { chatId: cid(5), messageId: mid(2), rowId: own.id } })
    s.session.registry.run(messageCommandIds.delete)
    expect(s.lastIntent().intent).toEqual({ kind: "deleteMessages", chatId: cid(5), messageIds: [mid(2)] })
    // Cmd+Delete on a message still sending cancels it.
    s.session.actions.setFocused(sending.id)
    s.session.registry.run(messageCommandIds.delete)
    expect(s.lastIntent().intent).toEqual({ kind: "deleteMessages", chatId: cid(5), messageIds: [], clientKeys: ["80"] })
  })

  it("asks before deleting a sent message when the view gives a confirm hook, and never before a cancel", async () => {
    const s = await setup()
    const asked: (() => void)[] = []
    s.session.attachActions({ ...s.hooks, confirmDelete: (_target, proceed) => asked.push(proceed) })
    s.session.actions.setFocused(own.id)
    const before = s.lastIntent()
    // The keyboard command, and the row menu's action, both ask.
    s.session.registry.run(messageCommandIds.delete)
    expect(s.session.actions.delete(s.session.actions.focused.get()!)).toBeUndefined()
    expect(asked).toHaveLength(2)
    expect(s.lastIntent()).toBe(before)
    // Declining is doing nothing; confirming deletes.
    asked[0]!()
    expect(s.lastIntent().intent).toEqual({ kind: "deleteMessages", chatId: cid(5), messageIds: [mid(2)] })
    // A message still sending is cancelled at once.
    s.session.actions.setFocused(sending.id)
    s.session.registry.run(messageCommandIds.delete)
    expect(asked).toHaveLength(2)
    expect(s.lastIntent().intent).toEqual({ kind: "deleteMessages", chatId: cid(5), messageIds: [], clientKeys: ["80"] })
  })

  it("tells the view when an action is refused offline, once", async () => {
    const s = await setup()
    s.session.attachActions(s.hooks)
    s.session.actions.setFocused(own.id)
    s.session.registry.run(messageCommandIds.delete)
    s.endpoint.patch({ settled: [{ tx: s.lastIntent().tx, status: "rejected", reason: "offline" }] })
    await s.flush()
    expect(s.notices).toEqual([expect.objectContaining({ kind: "offline", title: "You're offline" })])
  })

  it("adds a reaction from an emoji in the text, and never takes one away", async () => {
    const s = await setup()
    const { actions } = s.session
    expect(actions.addReaction(actions.target(theirs.id)!, "🎉")).toBeDefined()
    expect(s.lastIntent().intent).toEqual({ kind: "react", chatId: cid(5), messageId: theirs.messageId, emoji: "🎉", action: "add" })
    const before = s.lastIntent()
    const mine = { emoji: "🎉", count: 1, mine: true, userIds: [] } as never
    const target = actions.target(theirs.id)!
    expect(actions.addReaction({ ...target, row: { ...target.row, reactions: [mine] } }, "🎉")).toBeUndefined()
    // Not on its way yet.
    expect(actions.addReaction(actions.target(sending.id)!, "🎉")).toBeUndefined()
    expect(s.lastIntent()).toBe(before)
  })

  it("tells the view when an accepted action ends uncertain, and passes a bot's answer on", async () => {
    const s = await setup()
    const answers: unknown[] = []
    s.session.attachActions({ ...s.hooks, answer: (answer) => answers.push(answer) })
    const target = s.session.actions.target(theirs.id)!
    s.session.actions.toggleReaction(target, "👍")
    const react = s.lastIntent().tx
    s.session.actions.invokeAction(target, "go")
    const press = s.lastIntent().tx
    s.endpoint.patch({ settled: [{ tx: react, status: "accepted" }, { tx: press, status: "accepted" }] })
    await s.flush()
    s.endpoint.patch({
      settled: [
        { tx: react, status: "uncertain" },
        { tx: press, status: "confirmed", answer: { kind: "alert", text: "Done" } },
      ],
    })
    await s.flush()
    expect(s.notices).toEqual([expect.objectContaining({ kind: "uncertain", tone: "warning" })])
    expect(answers).toEqual([{ kind: "alert", text: "Done" }])
  })
})

describe("Reply in Thread", () => {
  const start = async () => {
    const s = await setup()
    const opened: unknown[] = []
    s.session.attachActions({ ...s.hooks, open: (destination) => opened.push(destination) })
    void s.session.actions.replyInThread(s.session.actions.target(theirs.id)!)
    const { tx, intent } = s.lastIntent()
    expect(intent).toEqual({ kind: "createReplyThread", chatId: cid(5), messageId: mid(1) })
    const settle = async (...results: Omit<IntentResult, "tx">[]) => {
      s.endpoint.patch({ settled: results.map((result) => ({ tx, ...result })) })
      await s.flush()
    }
    return { ...s, opened, settle }
  }
  const thread = (id: number) => ({ kind: "thread", parentChatId: cid(5), threadId: cid(id) })

  it("opens the thread as soon as it is here, once", async () => {
    const s = await start()
    await s.settle({ status: "accepted", created: { chatId: cid(90) } })
    expect(s.opened).toEqual([thread(90)])
    // Another one on the server: the pane that shows it goes there by itself.
    await s.settle({ status: "confirmed", created: { chatId: cid(91) } })
    expect(s.opened).toEqual([thread(90)])
    expect(s.notices).toEqual([])
  })

  it("waits for a thread that the server makes first", async () => {
    const s = await start()
    await s.settle({ status: "accepted" })
    expect(s.opened).toEqual([])
    await s.settle({ status: "confirmed", created: { chatId: cid(91) } })
    expect(s.opened).toEqual([thread(91)])

    const both = await start()
    await both.settle({ status: "accepted" }, { status: "confirmed", created: { chatId: cid(92) } })
    expect(both.opened).toEqual([thread(92)])
  })

  it("says why a thread that had opened is no more, and nothing about one still on its way", async () => {
    const refused = await start()
    await refused.settle({ status: "accepted", created: { chatId: cid(90) } })
    await refused.settle({ status: "rejected", reason: "server" })
    expect(refused.notices).toEqual([expect.objectContaining({ kind: "refused", title: "Couldn't start the thread" })])

    const waiting = await start()
    await waiting.settle({ status: "accepted", created: { chatId: cid(90) } })
    await waiting.settle({ status: "uncertain" })
    expect(waiting.notices).toEqual([])
  })
})

describe("message row actions", () => {
  it("lists the viewer's sent message as the Mac menu does, with shortcut hints", async () => {
    const s = await setup()
    s.session.attachActions(s.hooks)
    const actions = messageRowActions(s.session.actions, own.id)
    expect(ids(actions)).toEqual(["reply", "edit", "react", "ack", "pin", "copyLink", "copyText", "delete"])
    expect(actions.find((a) => a.id === "reply")).toMatchObject({ icon: "reply", group: "reply" })
    expect(actions.find((a) => a.id === "edit")?.shortcut).toBe("⌘E")
    expect(actions.find((a) => a.id === "copyText")?.shortcut).toBe("⌘C")
    expect(actions.find((a) => a.id === "delete")).toMatchObject({ shortcut: "⌘⌫", destructive: true, enabled: true })
    expect(actions.filter((a) => a.quick).map((a) => a.id)).toEqual(["react"])
  })

  it("has the Mac's hover buttons when the app can open a thread: Reply in Thread, or Open Thread, then Add Reaction", async () => {
    const s = await setup()
    s.session.attachActions({ ...s.hooks, open: () => {} })
    const quick = () => messageRowActions(s.session.actions, theirs.id).flatMap((a) => (a.quick ? [[a.label, a.icon]] : []))
    expect(quick()).toEqual([["Reply in Thread", "replyInThread"], ["Add Reaction…", "react"]])
    s.endpoint.patch({ rows: upserts({ ...theirs, replies: { chatId: cid(9), replyCount: 2, hasUnread: false, recentReplierUserIds: [] } } as never) })
    await s.flush()
    expect(quick()[0]).toEqual(["Open Thread", "replyInThread"])
  })

  it("lists someone else's message without Edit", async () => {
    const s = await setup({ platform: "windows" })
    s.session.attachActions(s.hooks)
    const actions = messageRowActions(s.session.actions, theirs.id)
    expect(ids(actions)).toEqual(["reply", "react", "ack", "pin", "copyLink", "copyText", "delete"])
    // A browser owns Ctrl+R: no hint for Reply there.
    expect(actions.find((a) => a.id === "reply")?.shortcut).toBeUndefined()
    expect(actions.find((a) => a.id === "delete")?.shortcut).toBe("Ctrl+Backspace")
  })

  it("takes the link preview off the viewer's own message, and offers it on no other", async () => {
    const s = await setup()
    s.session.attachActions(s.hooks)
    const preview = { kind: "urlPreview", id: "70", title: "Example" } as const
    const task = { kind: "externalTask", id: "71", taskId: "T-1", application: "linear", title: "Fix" } as const
    const remove = (id: typeof own.id) => messageRowActions(s.session.actions, id).find((a) => a.id === "removeLinkPreview")
    s.endpoint.patch({ rows: upserts({ ...own, attachments: [task] } as never, { ...theirs, attachments: [preview] } as never) })
    await s.flush()
    expect(remove(own.id)).toBeUndefined()
    expect(remove(theirs.id)).toBeUndefined()
    s.endpoint.patch({ rows: upserts({ ...own, attachments: [task, preview] } as never) })
    await s.flush()
    expect(remove(own.id)).toMatchObject({ label: "Remove Link Preview", enabled: true })
    remove(own.id)!.run({ rowId: own.id, via: "menu" })
    expect(s.lastIntent().intent).toEqual({ kind: "removeLinkPreview", chatId: cid(5), messageId: mid(2), attachmentId: "70" })
  })

  it("lists a sending message with Cancel, and a failed one with Resend and Delete", async () => {
    const s = await setup()
    s.session.attachActions(s.hooks)
    expect(ids(messageRowActions(s.session.actions, sending.id))).toEqual(["copyText", "cancel"])
    expect(ids(messageRowActions(s.session.actions, failed.id))).toEqual(["copyText", "resend", "delete"])
    messageRowActions(s.session.actions, failed.id).find((a) => a.id === "resend")!.run({ rowId: failed.id, via: "menu" })
    expect(s.lastIntent().intent).toEqual({ kind: "retrySend", chatId: cid(5), clientKey: "81" })
    messageRowActions(s.session.actions, sending.id).find((a) => a.id === "cancel")!.run({ rowId: sending.id, via: "menu" })
    expect(s.lastIntent().intent).toMatchObject({ kind: "deleteMessages", clientKeys: ["80"] })
  })

  it("pins a message that is not pinned and unpins one that is", async () => {
    const s = await setup()
    const pin = () => messageRowActions(s.session.actions, own.id).find((a) => a.id === "pin")!
    expect(pin().label).toBe("Pin")
    pin().run({ rowId: own.id, via: "menu" })
    expect(s.lastIntent().intent).toEqual({ kind: "pinMessage", chatId: cid(5), messageId: own.messageId, unpin: false })
    s.endpoint.patch({ rows: upserts(chatRow(5, { title: "Ops", pinnedMessageIds: [own.messageId!] })) })
    await s.flush()
    expect(pin().label).toBe("Unpin")
    pin().run({ rowId: own.id, via: "menu" })
    expect(s.lastIntent().intent).toMatchObject({ kind: "pinMessage", unpin: true })
  })

  it("leaves out what has no hook, and passes the quick action's anchor and button to the picker", async () => {
    const s = await setup()
    // Pin needs no view hook: it is an intent.
    expect(ids(messageRowActions(s.session.actions, own.id))).toEqual(["ack", "pin", "delete"])
    s.session.attachActions(s.hooks)
    const anchor = { x: 1, y: 2, width: 3, height: 4 }
    messageRowActions(s.session.actions, own.id).find((a) => a.id === "react")!.run({ rowId: own.id, via: "quick", anchor, button: "the button" })
    expect(s.calls.at(-1)).toMatchObject({ hook: "react", value: { anchor, button: "the button" } })
    expect(messageRowActions(s.session.actions, "5:999")).toEqual([])
  })

  it("disables what needs the chat model once the chat is not resident", async () => {
    const s = await setup()
    s.session.attachActions(s.hooks)
    s.lease.release()
    s.session.openChat(cid(6)).release()
    expect(s.session.chats.peek(cid(5))).toBeUndefined()
    // The rows are still in the store until the core removes them.
    const actions = messageRowActions(s.session.actions, own.id)
    expect(actions.find((a) => a.id === "delete")?.enabled).toBe(false)
    expect(actions.find((a) => a.id === "reply")?.enabled).toBe(true)
    expect(messageRowActions(s.session.actions, failed.id).find((a) => a.id === "resend")?.enabled).toBe(false)
  })
})

describe("sidebar row actions", () => {
  const item = (s: Awaited<ReturnType<typeof setup>>, extra: Parameters<typeof dialogRow>[1]) => {
    const dialog = dialogRow(5, extra)
    s.endpoint.patch({ rows: upserts(dialog) })
    return s.session.sidebar.item(rowKeyOf(dialog))
  }

  it("builds the basic menu and maps each entry to its dialog intent", async () => {
    const s = await setup()
    s.session.attachActions(s.hooks)
    const signal = item(s, { unreadCount: 2 })
    await s.flush()
    const actions = sidebarRowActions(s.session.actions, signal.peek()!)
    expect(actions.map((a) => a.id)).toEqual(["pin", "read", "close", "archive", "settings", "notifications", "follow", "link", "copyLink"])
    const run = (id: string) => {
      const action = actions.find((a) => a.id === id)!
      if (action.kind !== "separator" && action.kind !== "submenu") action.run()
      return s.lastIntent().intent
    }
    expect(actions.find((a) => a.id === "read")).toMatchObject({ label: "Mark as Read" })
    expect(run("pin")).toEqual({ kind: "setDialogPinned", chatId: cid(5), pinned: true })
    expect(run("read")).toEqual({ kind: "readAll", chatId: cid(5) })
    expect(run("close")).toEqual({ kind: "setDialogOpen", chatId: cid(5), open: false })
    expect(run("archive")).toEqual({ kind: "setDialogArchived", chatId: cid(5), archived: true })
    run("copyLink")
    expect(s.calls.at(-1)).toEqual({ hook: "copyLink", value: { kind: "chat", chatId: cid(5) } })
  })

  it("offers Open in New Tab with the open hook, and Rename Thread with its own, for a thread only", async () => {
    const s = await setup()
    const opened: unknown[] = []
    s.session.attachActions({
      open: (...args) => void opened.push(args),
      renameThread: (chatId) => void opened.push(["rename", chatId]),
    })
    const thread = item(s, {})
    await s.flush()
    const actions = sidebarRowActions(s.session.actions, thread.peek()!)
    expect(ids(actions).slice(-3)).toEqual(["link", "newTab", "rename"])
    for (const action of actions.slice(-2)) if (action.kind === undefined || action.kind === "action") action.run()
    expect(opened).toEqual([
      [{ kind: "chat", chatId: cid(5) }, "newTab"],
      ["rename", cid(5)],
    ])

    // A direct message has no name of its own.
    const direct = item(s, { peerUserId: uid(9) })
    await s.flush()
    expect(ids(sidebarRowActions(s.session.actions, direct.peek()!)).slice(-2)).toEqual(["link", "newTab"])
  })

  it("offers the dialog's notification modes (the current one checked) and Follow or Unfollow for a thread, never for a direct message", async () => {
    const s = await setup()
    const thread = item(s, { notificationMode: "mentions", followMode: "following" })
    await s.flush()
    const actions = sidebarRowActions(s.session.actions, thread.peek()!)
    const notifications = actions.find((a) => a.id === "notifications")
    if (notifications?.kind !== "submenu") throw new Error("no Notifications submenu")
    expect(notifications.label).toBe("Notifications")
    expect(notifications.actions.map((a) => (a.kind === "radio" ? [a.label, a.checked] : a.id))).toEqual([
      ["Default", false],
      ["All", false],
      ["Mentions", true],
      ["None", false],
    ])
    for (const [index, mode] of (["default", "all", "mentions", "none"] as const).entries()) {
      const choice = notifications.actions[index]!
      if (choice.kind === "radio") choice.run()
      expect(s.lastIntent().intent).toEqual({ kind: "setDialogNotifications", chatId: cid(5), mode })
    }
    const follow = actions.find((a) => a.id === "follow")
    expect(follow).toMatchObject({ label: "Unfollow Thread" })
    if (follow && (follow.kind === undefined || follow.kind === "action")) follow.run()
    expect(s.lastIntent().intent).toEqual({ kind: "setDialogFollow", chatId: cid(5), mode: "unfollowed" })

    // No mode: Default is checked; not followed: Follow Thread.
    const plain = item(s, {})
    await s.flush()
    const fresh = sidebarRowActions(s.session.actions, plain.peek()!)
    const freshNotifications = fresh.find((a) => a.id === "notifications")
    expect(freshNotifications?.kind === "submenu" && freshNotifications.actions.find((a) => a.kind === "radio" && a.checked)?.id).toBe("notifications-default")
    const followNow = fresh.find((a) => a.id === "follow")
    expect(followNow).toMatchObject({ label: "Follow Thread" })
    if (followNow && (followNow.kind === undefined || followNow.kind === "action")) followNow.run()
    expect(s.lastIntent().intent).toEqual({ kind: "setDialogFollow", chatId: cid(5), mode: "following" })

    // A direct message has the modes but nothing to follow.
    const direct = item(s, { peerUserId: uid(9) })
    await s.flush()
    const dm = sidebarRowActions(s.session.actions, direct.peek()!)
    expect(dm.some((a) => a.id === "notifications")).toBe(true)
    expect(dm.some((a) => a.id === "follow")).toBe(false)
  })

  it("offers Mark as Unread, Unpin and Unarchive by state, and Close or Keep for a temporary row", async () => {
    const s = await setup()
    const read = item(s, { pinned: true, archived: true })
    await s.flush()
    const labels = sidebarRowActions(s.session.actions, read.peek()!).map((a) => (a.kind === "separator" ? "-" : a.label))
    expect(labels).toEqual(["Unpin", "Mark as Unread", "Close from Sidebar", "Unarchive", "-", "Notifications", "Follow Thread"])
    const markUnread = sidebarRowActions(s.session.actions, read.peek()!).find((a) => a.id === "read")!
    if (markUnread.kind === undefined || markUnread.kind === "action") markUnread.run()
    expect(s.lastIntent().intent).toEqual({ kind: "markUnread", chatId: cid(5) })

    // Read, but a mention or a reaction in it is not seen yet.
    for (const waiting of [{ unreadMentionsCount: 1 }, { unreadReactionsCount: 2 }]) {
      const waits = item(s, waiting)
      await s.flush()
      expect(sidebarRowActions(s.session.actions, waits.peek()!).find((a) => a.id === "read")).toMatchObject({ label: "Mark as Read" })
    }

    const temporary = item(s, { open: false })
    await s.flush()
    const actions = sidebarRowActions(s.session.actions, temporary.peek()!)
    expect(actions.map((a) => a.id)).toEqual(["close", "temporary", "keep"])
    const keep = actions.find((a) => a.id === "keep")!
    if (keep.kind === undefined || keep.kind === "action") keep.run()
    expect(s.lastIntent().intent).toEqual({ kind: "setDialogOpen", chatId: cid(5), open: true })

    // Listed in All Chats and not in the sidebar's own list: there is nothing to close.
    expect(ids(sidebarRowActions(s.session.actions, { ...temporary.peek()!, temporary: false }))).not.toContain("close")
  })

  it("closing the chat on screen leaves it, or it would stay in the list as a temporary row", async () => {
    const s = await setup()
    const opened: unknown[] = []
    s.session.attachActions({ ...s.hooks, open: (destination) => void opened.push(destination) })
    const close = (signal: ReturnType<typeof item>) => {
      const action = sidebarRowActions(s.session.actions, { ...signal.peek()!, selected: true }).find((a) => a.id === "close")!
      if (action.kind === undefined || action.kind === "action") action.run()
    }
    const open = item(s, {})
    await s.flush()
    close(open)
    expect(opened).toEqual([{ kind: "empty" }])
    expect(s.lastIntent().intent).toEqual({ kind: "setDialogOpen", chatId: cid(5), open: false })

    // A temporary row is there only because it is on screen: leaving is all there is to do.
    const temporary = item(s, { open: false })
    await s.flush()
    const before = s.lastIntent()
    close(temporary)
    expect(opened).toEqual([{ kind: "empty" }, { kind: "empty" }])
    expect(s.lastIntent()).toBe(before)
  })

  it("reports a refused dialog intent", async () => {
    const s = await setup()
    s.session.attachActions(s.hooks)
    const signal = item(s, {})
    await s.flush()
    const pin = sidebarRowActions(s.session.actions, signal.peek()!).find((a) => a.id === "pin")!
    if (pin.kind === undefined || pin.kind === "action") pin.run()
    s.endpoint.patch({ settled: [{ tx: s.lastIntent().tx, status: "rejected", reason: "storageFull" }] })
    await s.flush()
    expect(s.notices).toEqual([expect.objectContaining({ kind: "storageFull", text: "Couldn't pin the chat because storage on this device is full." })])
  })
})

describe("session health", () => {
  it("tells offline from connecting from a stalled sync, and retries sync", async () => {
    const s = await setup()
    const set = (extra: Parameters<typeof coreResource>[0]) =>
      s.endpoint.patch({ resources: [{ sub: s.coreSub, value: coreResource(extra) }] })
    expect(s.session.health.peek()).toEqual({ kind: "ok" })

    set({ connection: "waitingForNetwork" })
    await s.flush()
    // After a connection, the delay applies as it does to `connection`.
    expect(s.session.health.peek()).toEqual({ kind: "ok" })
    s.time.advance(1_000)
    expect(s.session.health.peek()).toEqual({ kind: "offline" })
    // While shown, a change shows at once.
    set({ connection: "connecting" })
    await s.flush()
    expect(s.session.health.peek()).toEqual({ kind: "connecting" })

    const stall = { scope: "chat" as const, chatId: cid(5), reason: "retryLimit" as const }
    set({ stalledSync: [stall] })
    await s.flush()
    expect(s.session.health.peek()).toEqual({ kind: "syncStalled", stalls: [stall], retryable: true })
    expect(s.session.stalledSync.peek()).toEqual([stall])

    const retry = s.session.retrySync()
    expect(s.lastIntent().intent).toEqual({ kind: "retrySync" } satisfies Intent)
    s.endpoint.patch({
      resources: [{ sub: s.coreSub, value: coreResource() }],
      settled: [{ tx: retry.tx, status: "confirmed" }],
    })
    await s.flush()
    expect(await retry).toEqual({ status: "accepted", tx: retry.tx })
    expect(await retry.outcome).toEqual({ status: "confirmed", tx: retry.tx })
    expect(s.session.health.peek()).toEqual({ kind: "ok" })

    set({ stalledSync: [{ scope: "account", reason: "repairUnavailable" }] })
    await s.flush()
    expect(s.session.health.peek()).toMatchObject({ kind: "syncStalled", retryable: false })
    set({ connection: "sessionRevoked" })
    await s.flush()
    expect(s.session.health.peek()).toEqual({ kind: "refused" })
  })
})

describe("chat dialogs and the window's trim through the session", () => {
  it("finds a chat's dialog through the chat row's `dialogId`, archived or not, and follows both rows", async () => {
    const s = await setup()
    const dialog = s.session.dialogFor(cid(5))
    expect(dialog.peek()).toBeUndefined()
    // An archived dialog, which no sidebar list of the session carries; the chat row names it.
    s.endpoint.patch({ rows: upserts(dialogRow(5, { archived: true, unreadCount: 3, readMaxId: mid(1) })) })
    await s.flush()
    expect(dialog.peek()).toMatchObject({ archived: true, unreadCount: 3 })
    expect(s.session.dialogFor(cid(5))).toBe(dialog)
    // A chat row that names no dialog (or another one) has none here: no second index guesses.
    s.endpoint.patch({ rows: upserts(chatRow(5, { title: "Ops", dialogId: undefined })) })
    await s.flush()
    expect(dialog.peek()).toBeUndefined()
    s.endpoint.patch({ rows: upserts(chatRow(5, { title: "Ops" })) })
    await s.flush()
    expect(dialog.peek()).toMatchObject({ archived: true, unreadCount: 3 })
    expect(s.lease.model.readState.peek()).toEqual({ unreadCount: 3, readMaxId: mid(1) })
  })

  it("sends the trim command on the chat window's subscription", async () => {
    const s = await setup()
    expect(s.lease.model.trimWindow({ from: mid(2), to: mid(2) })).toBe(true)
    expect(s.endpoint.commands("trimWindow")).toEqual([{ kind: "trimWindow", sub: s.windowSub, keep: { from: mid(2) } }])
  })
})

describe("folders in the sidebar", () => {
  /** Folder 9 "Team" 🚀 with chats 2 and 3, an empty folder 8 "Later", then chat 5. */
  const inbox = async (team: Partial<FolderRow> = {}) => {
    const s = await setup()
    const folders: FolderRow[] = [
      { kind: "folder", id: "9", title: "Team", emoji: "🚀", order: "b", ...team },
      { kind: "folder", id: "8", title: "Later", order: "c" },
    ]
    const dialogs = [dialogRow(2, { folderId: "9", unreadCount: 2, order: "b1" }), dialogRow(3, { folderId: "9" }), dialogRow(5, { order: "d" })]
    const sub = s.sub((query) => query.kind === "sidebar" && query.mode === "inbox")
    s.endpoint.patch({
      rows: upserts(...folders, ...dialogs, chatRow(2, { dialogId: "2" as never }), chatRow(3, { dialogId: "3" as never }), chatRow(5, { title: "Ops", dialogId: "5" as never })),
      lists: [{ sub, op: "replace", keys: [folders[0]!, dialogs[0]!, dialogs[1]!, folders[1]!, dialogs[2]!].map(rowKeyOf) }],
      resources: [{ sub, value: { kind: "sidebar", parents: { ["dialog:2" as RowKey]: "folder:9" as RowKey, ["dialog:3" as RowKey]: "folder:9" as RowKey } } }],
    })
    await s.flush()
    const { sidebar, actions } = s.session
    const chat = (id: number) => sidebarChatActions(actions, sidebar, sidebar.item(`dialog:${id}` as RowKey).peek()!)
    const folder = (id: number) => sidebarFolderActions(actions, sidebar, sidebar.folder(`folder:${id}` as RowKey).peek()!)
    const run = (list: ReturnType<typeof chat>, id: string) => {
      const found = list.flatMap((action) => (action.kind === "submenu" ? [action, ...action.actions] : [action])).find((action) => action.id === id)
      if (!found || !("run" in found)) throw new Error(`no ${id}`)
      found.run()
    }
    const intents = () => s.endpoint.commands("intent").map((command) => command.intent)
    return { ...s, chat, folder, run, intents }
  }
  const labels = (list: readonly { kind?: string; label?: string }[]) => list.map((action) => (action.kind === "separator" ? "-" : action.label))

  it("offers a chat the folders it can go to, after what is about the chat itself", async () => {
    const s = await inbox()
    const list = s.chat(5)
    const at = ids(list).indexOf("folder")
    expect(ids(list).slice(at - 1, at + 2)).toEqual(["folderPart", "folder", expect.any(String)])
    const move = list[at]!
    expect(move.kind === "submenu" && labels(move.actions)).toEqual(["🚀 Team", "Later", "-", "New Folder"])
    s.run(list, "folder-9")
    expect(s.intents().at(-1)).toEqual({ kind: "moveDialog", chatId: cid(5), pinned: false, folderId: "9" })
    s.run(list, "newFolder")
    expect(s.intents().at(-1)).toEqual({ kind: "createFolder", chatIds: [cid(5)], place: { order: "d" } })
  })

  it("takes a chat out of its folder, and pins none in one", async () => {
    const s = await inbox()
    const list = s.chat(2)
    expect(ids(list)).not.toContain("pin")
    const move = list.find((action) => action.id === "folder")!
    expect(move.kind === "submenu" && labels(move.actions)).toEqual(["Later", "-", "New Folder"])
    s.run(list, "leaveFolder")
    expect(s.intents().at(-1)).toEqual({ kind: "moveDialog", chatId: cid(2), pinned: false, after: { folderId: "9" }, before: { folderId: "8" } })
  })

  it("makes a folder where the chat stands: not among the pinned for one that was pinned once, nor inside the folder it is in", async () => {
    const s = await inbox()
    const made = () => s.intents().at(-1)
    s.endpoint.patch({ rows: upserts(dialogRow(5, { order: "d", pinnedOrder: "a" })) })
    await s.flush()
    s.run(s.chat(5), "newFolder")
    expect(made()).toEqual({ kind: "createFolder", chatIds: [cid(5)], place: { order: "d" } })
    s.endpoint.patch({ rows: upserts(dialogRow(5, { order: "d", pinned: true, pinnedOrder: "a" })) })
    await s.flush()
    s.run(s.chat(5), "newFolder")
    expect(made()).toEqual({ kind: "createFolder", chatIds: [cid(5)], place: { order: "d", pinnedOrder: "a" } })
    s.run(s.chat(2), "newFolder")
    expect(made()).toEqual({ kind: "createFolder", chatIds: [cid(2)] })
  })

  it("closes a chat with the threads under it, and leaves the one on screen", async () => {
    const s = await inbox()
    const sub = s.sub((query) => query.kind === "sidebar" && query.mode === "inbox")
    const threads = [dialogRow(6), dialogRow(7)]
    s.endpoint.patch({
      rows: upserts(...threads, ...[6, 7].map((id) => chatRow(id, { parentChatId: cid(5), dialogId: String(id) as never }))),
      lists: [{ sub, op: "replace", keys: ["dialog:5", "dialog:6", "dialog:7"] as RowKey[] }],
      resources: [{ sub, value: { kind: "sidebar", parents: { ["dialog:6" as RowKey]: "dialog:5" as RowKey, ["dialog:7" as RowKey]: "dialog:6" as RowKey } } }],
    })
    await s.flush()
    const opened: unknown[] = []
    s.session.attachActions({ ...s.hooks, open: (destination) => opened.push(destination) })
    s.session.workspace.open({ kind: "chat", chatId: cid(7) })
    s.session.sidebar.setExpanded("dialog:5" as RowKey, false)
    const before = s.intents().length
    s.run(s.chat(5), "close")
    expect(opened).toEqual([{ kind: "empty" }])
    expect(s.intents().slice(before)).toEqual([5, 6, 7].map((id) => ({ kind: "setDialogOpen", chatId: cid(id), open: false })))
  })

  it("leaves the chat on screen when its folder is closed, and no other", async () => {
    const s = await inbox()
    const opened: unknown[] = []
    s.session.attachActions({ ...s.hooks, open: (destination) => opened.push(destination) })
    s.session.workspace.open({ kind: "chat", chatId: cid(5) })
    s.run(s.folder(9), "close")
    expect(opened).toEqual([])
    s.session.workspace.open({ kind: "chat", chatId: cid(3) })
    s.run(s.folder(9), "ungroup")
    expect(opened).toEqual([])
    s.run(s.folder(9), "close")
    expect(opened).toEqual([{ kind: "empty" }])
  })

  it("has a folder's own menu", async () => {
    const s = await inbox()
    expect(labels(s.folder(9))).toEqual(["Pin", "-", "Mark All as Read", "-", "Ungroup (Keep Chats)", "Close Folder and Chats"])
    const edited: unknown[] = []
    s.session.attachActions({ ...s.hooks, editFolder: (folder, emoji) => edited.push([folder.title, emoji]) })
    expect(labels(s.folder(8))).toEqual(["Pin", "Rename Folder…", "Change Emoji…", "-", "Mark All as Read", "-", "Delete Folder"])
    s.run(s.folder(9), "rename")
    s.run(s.folder(9), "emoji")
    expect(edited).toEqual([["Team", undefined], ["Team", true]])

    s.run(s.folder(9), "pin")
    expect(s.intents().at(-1)).toEqual({ kind: "moveFolder", folderId: "9", pinned: true })
    s.run(s.folder(9), "read")
    expect(s.intents().at(-1)).toEqual({ kind: "readAll", chatId: cid(2) })
    expect(s.folder(8).find((action) => action.id === "read")).toMatchObject({ enabled: false })
    s.run(s.folder(9), "ungroup")
    expect(s.intents().at(-1)).toEqual({ kind: "deleteFolder", folderId: "9", closeChats: false })
    s.run(s.folder(8), "delete")
    expect(s.intents().at(-1)).toEqual({ kind: "deleteFolder", folderId: "8", closeChats: false })
    s.run(s.folder(9), "close")
    expect(s.intents().at(-1)).toEqual({ kind: "deleteFolder", folderId: "9", closeChats: true })
  })

  it("says Unpin on a pinned folder", async () => {
    const s = await inbox({ pinnedOrder: "a" })
    expect(labels(s.folder(9))[0]).toBe("Unpin")
    s.run(s.folder(9), "pin")
    expect(s.intents().at(-1)).toEqual({ kind: "moveFolder", folderId: "9", pinned: false })
  })
})

describe("sidebar readiness through the session", () => {
  it("is ready once the core answers the visible mode", async () => {
    const h = harness()
    const session = new AccountSession({ userId: me as UserID, token: "t", clock: h.time, connect: () => h.connection() })
    expect(session.sidebar.ready.peek()).toBe(false)
    const inbox = h.sub((query) => query.kind === "sidebar" && query.mode === "inbox")
    h.endpoint.patch({ lists: [{ sub: inbox, op: "replace", keys: [] }] })
    await h.flush()
    expect(session.sidebar.ready.peek()).toBe(true)
    session.dispose()
  })
})
