/**
 * The notification and badge controllers over a real `AccountSession`, a
 * scripted core and the fake platform, on manual clocks.
 */

import { rowKeyOf, type DialogRow, type MessageActionButton, type MessageRow } from "@inline/core-protocol"
import type { UserID } from "@inline/ids"
import { createFakePlatform } from "@inline/platform/testing"
import { signal } from "@inline/reactive"
import { describe, expect, it, vi } from "vitest"
import { OWNER_WAIT_MS } from "./buttons"
import { AUTHOR_WAIT_MS, type NotificationSettings } from "./notification-controller"
import { NOTIFICATIONS_STORAGE_KEY, NotificationSwitch } from "./switch"
import { createViewingTracker, type ViewingChannel } from "./viewing"
import {
  chatRow,
  cid,
  dialogRow,
  did,
  ME,
  message,
  mid,
  setup,
  uid,
  userRow,
  windowResource,
  type Context,
} from "./test-support"

const ann = userRow(1, "Ann")

/** A direct message with Ann (chat 5) in the sidebar, its window open with message 50. */
const dmWithAnn = async (c: Context, extra: { readMaxId?: number } = {}) => {
  await c.sidebar([
    ann,
    chatRow(5, { peerUserId: uid(1) }),
    dialogRow(5, { peerUserId: uid(1), unreadCount: 1, ...(extra.readMaxId ? { readMaxId: mid(extra.readMaxId) } : {}) }),
  ])
  return c.openChat(5, [message(5, 50)])
}

const tag = (chat: number, id: number) => `chat_${chat}_message_${id}`

/** An in-memory `BroadcastChannel`: every other member gets each message. */
const channelHub = () => {
  const members = new Set<{ listeners: Set<(event: { data: unknown }) => void> }>()
  return (): ViewingChannel & { close(): void } => {
    const member = { listeners: new Set<(event: { data: unknown }) => void>() }
    members.add(member)
    return {
      postMessage(data) {
        for (const other of members) if (other !== member) for (const listener of other.listeners) listener({ data })
      },
      addEventListener: (_type, listener) => void member.listeners.add(listener),
      removeEventListener: (_type, listener) => void member.listeners.delete(listener),
      close: () => void members.delete(member),
    }
  }
}

const memoryStorage = () => {
  const data = new Map<string, string>()
  return { data, getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => void data.set(key, value), removeItem: (key: string) => void data.delete(key) }
}

describe("badge", () => {
  it("follows the prominent unread count, increases after 500 ms, decreases at once, clears on dispose", async () => {
    const c = setup()
    const attachment = c.attach()
    await c.sidebar([dialogRow(1, { peerUserId: uid(1), unreadCount: 2 }), dialogRow(2, { unreadCount: 3 })])
    // The thread's unread is muted; only the DM counts.
    expect(c.session.badgeCount.peek()).toBe(1)
    c.fake.clock.advance(499)
    expect(c.fake.badge.applied).toEqual([])
    c.fake.clock.advance(1)
    expect(c.fake.badge.applied).toEqual([1])

    await c.sidebar([dialogRow(1, { peerUserId: uid(1), unreadCount: 2 }), dialogRow(3, { peerUserId: uid(3), unreadCount: 1 })])
    c.fake.clock.advance(500)
    expect(c.fake.badge.applied).toEqual([1, 2])

    await c.sidebar([dialogRow(1, { peerUserId: uid(1), unreadCount: 0 }), dialogRow(3, { peerUserId: uid(3), unreadCount: 1 })])
    expect(c.fake.badge.applied).toEqual([1, 2, 1])

    attachment()
    expect(c.fake.badge.applied).toEqual([1, 2, 1, 0])
    expect(c.fake.platform.badge.count.peek()).toBe(0)
  })

  it("shows the count at once on sign-in and when the setting is turned back on", async () => {
    const c = setup()
    await c.sidebar([dialogRow(1, { peerUserId: uid(1), unreadCount: 1 })])
    const enabled = signal(true)
    c.attach({ badgeEnabled: enabled })
    expect(c.fake.badge.applied).toEqual([1])
    enabled.set(false)
    expect(c.fake.badge.applied).toEqual([1, 0])
    enabled.set(true)
    expect(c.fake.badge.applied).toEqual([1, 0, 1])
  })
})

describe("message notifications", () => {
  it("shows one notification for a new incoming message in a chat that is not being viewed", async () => {
    const c = setup()
    const sounds: unknown[] = []
    c.attach({ onSound: (event) => sounds.push(event) })
    await dmWithAnn(c)
    expect(c.fake.notifications.shown).toEqual([])

    await c.arrive(5, message(5, 51, "Lunch\n  at   noon?"))
    expect(c.fake.notifications.shown).toEqual([
      {
        tag: tag(5, 51),
        title: "Ann",
        body: "Lunch at noon?",
        group: "chat_5",
        silent: false,
        urgent: false,
        url: "/c/5/m/51",
        data: { kind: "message", chatId: "5", messageId: "51", userId: ME },
      },
    ])
    expect(sounds).toEqual([{ chatId: cid(5), messageId: mid(51), urgent: false }])
    expect(c.attachment?.controller.openTags()).toEqual([tag(5, 51)])
  })

  it("shows a notification without a sound while sounds are off", async () => {
    const c = setup()
    const sounds: unknown[] = []
    c.attach({ onSound: (event) => sounds.push(event), settings: { soundEnabled: () => false } })
    await dmWithAnn(c)
    await c.arrive(5, message(5, 51))
    expect(c.fake.notifications.shown).toMatchObject([{ tag: tag(5, 51), silent: true }])
    expect(sounds).toEqual([])
  })

  it("titles a thread message with the thread and its space, and puts the sender in the body", async () => {
    const c = setup()
    c.attach()
    await c.sidebar([ann, { kind: "space", id: "7", name: "Acme" } as never, chatRow(6, { title: "Design", spaceId: "7" as never }), dialogRow(6)])
    await c.openChat(6, [])
    await c.arrive(6, message(6, 1, "x".repeat(400)))
    const shown = c.fake.notifications.shown[0]
    expect(shown?.title).toBe("Design (Acme)")
    expect(shown?.body?.startsWith("Ann: xxx")).toBe(true)
    expect(Array.from(shown?.body ?? "").length).toBeLessThanOrEqual(240)
  })

  it("shows nothing in a follower context, and notifies once this context leads", async () => {
    const c = setup({ role: "follower" })
    c.attach()
    await dmWithAnn(c)
    await c.arrive(5, message(5, 51))
    expect(c.fake.notifications.shown).toEqual([])

    c.role.set("leader")
    await c.arrive(5, message(5, 52))
    expect(c.fake.notifications.shown.map((n) => n.tag)).toEqual([tag(5, 52)])
  })

  it("shows nothing while the chat is viewed in a visible, focused window, and notifies once focus leaves", async () => {
    const c = setup()
    c.attach()
    await dmWithAnn(c)
    c.session.workspace.open({ kind: "chat", chatId: cid(5) })
    await c.arrive(5, message(5, 51))
    expect(c.fake.notifications.shown).toEqual([])

    c.fake.lifecycle.setFocused(false)
    await c.arrive(5, message(5, 52))
    expect(c.fake.notifications.shown.map((n) => n.tag)).toEqual([tag(5, 52)])

    // Another chat on screen does not suppress this one.
    c.fake.lifecycle.setFocused(true)
    c.session.workspace.open({ kind: "chat", chatId: cid(8) })
    await c.arrive(5, message(5, 53))
    expect(c.fake.notifications.shown.map((n) => n.tag)).toEqual([tag(5, 52), tag(5, 53)])
  })

  it("never notifies for rows loaded by opening a chat or paging older or newer history", async () => {
    const c = setup()
    c.attach()
    await c.sidebar([ann, chatRow(5, { peerUserId: uid(1) }), dialogRow(5, { peerUserId: uid(1) })])
    // Opening: every row is fresh (under 2 minutes old) and unread.
    const window = await c.openChat(5, [message(5, 60), message(5, 61)])
    // Paging older.
    const older = [message(5, 40), message(5, 41)]
    await c.deliver({
      rows: older,
      lists: [{ sub: window.sub, keys: [...older.map(rowKeyOf), ...c.keys(window.sub)] }],
      windows: [{ sub: window.sub, value: windowResource({ hasOlder: true }) }],
    })
    // Jumping to a message, then back to the latest page, which brings two newer messages.
    const around = [message(5, 20), message(5, 21)]
    await c.deliver({
      rows: around,
      lists: [{ sub: window.sub, keys: around.map(rowKeyOf) }],
      windows: [{ sub: window.sub, value: windowResource({ atLatest: false, hasNewer: true }) }],
    })
    const latest = [message(5, 61), message(5, 62), message(5, 63)]
    await c.deliver({
      rows: latest,
      lists: [{ sub: window.sub, keys: latest.map(rowKeyOf) }],
      windows: [{ sub: window.sub, value: windowResource() }],
    })
    // A chat opened away from the latest page, paged newer up to it.
    await c.sidebar([ann, chatRow(5, { peerUserId: uid(1) }), dialogRow(5, { peerUserId: uid(1) }), dialogRow(6), chatRow(6, { title: "T" })])
    const other = await c.openChat(6, [message(6, 10)], { atLatest: false, hasNewer: true })
    const newer = [message(6, 10), message(6, 11), message(6, 12)]
    await c.deliver({
      rows: newer,
      lists: [{ sub: other.sub, keys: newer.map(rowKeyOf) }],
      windows: [{ sub: other.sub, value: windowResource() }],
    })
    expect(c.fake.notifications.shown).toEqual([])

    // A live arrival after all of that still notifies.
    await c.arrive(5, message(5, 64))
    await c.arrive(6, message(6, 13))
    expect(c.fake.notifications.shown.map((n) => n.tag)).toEqual([tag(5, 64), tag(6, 13)])
  })

  it("never notifies for the user's own messages, sent here or elsewhere", async () => {
    const c = setup()
    c.attach()
    await dmWithAnn(c)
    const model = c.session.chats.peek(cid(5))
    void model?.send("from this tab")
    await c.flush()
    await c.arrive(5, message(5, 51, "from my phone", { out: true, fromId: ME }))
    expect(c.fake.notifications.shown).toEqual([])
  })

  it("does not notify for a message older than two minutes or one already read", async () => {
    const c = setup()
    c.attach()
    await dmWithAnn(c, { readMaxId: 52 })
    // Delivered late: the message date is 3 minutes before now.
    await c.arrive(5, message(5, 51, "late", { date: Math.floor(1_700_000_100 - 180) }))
    c.fake.clock.advance(0)
    expect(c.fake.notifications.shown).toEqual([])
    // Read on another device before it reached this one.
    await c.arrive(5, message(5, 52))
    expect(c.fake.notifications.shown).toEqual([])
    await c.arrive(5, message(5, 53))
    expect(c.fake.notifications.shown.map((n) => n.tag)).toEqual([tag(5, 53)])
  })

  it("opens the chat at the message on click", async () => {
    const c = setup()
    c.attach()
    await dmWithAnn(c)
    await c.arrive(5, message(5, 51))
    c.fake.notifications.click(tag(5, 51))
    expect(c.session.workspace.focusedDestination.peek()).toEqual({ kind: "message", chatId: cid(5), messageId: mid(51) })
    expect(c.attachment?.controller.openTags()).toEqual([])
  })

  it("a click that names no message opens the chat, and one that names no chat is taken as it is", async () => {
    const c = setup()
    c.attach()
    await dmWithAnn(c)
    const { notifications } = c.fake.platform
    if (!notifications.available) throw new Error("no notifications")
    notifications.show({ tag: "chat", title: "Ann", data: { kind: "message", chatId: "5", userId: c.session.userId } })
    c.fake.notifications.click("chat")
    expect(c.session.workspace.focusedDestination.peek()).toEqual({ kind: "chat", chatId: cid(5) })
    notifications.show({ tag: "none", title: "Inline", data: { kind: "message", userId: c.session.userId } })
    c.fake.notifications.click("none")
    expect(c.session.workspace.focusedDestination.peek()).toEqual({ kind: "chat", chatId: cid(5) })
  })

  it("a click on another account's notification opens nothing here", async () => {
    const c = setup()
    c.attach()
    await dmWithAnn(c)
    const before = c.session.workspace.focusedDestination.peek()
    const { notifications } = c.fake.platform
    if (!notifications.available) throw new Error("no notifications")
    notifications.show({ tag: "theirs", title: "Ann", data: { kind: "message", chatId: "5", messageId: "51", userId: uid(77) } })
    c.fake.notifications.click("theirs")
    expect(c.session.workspace.focusedDestination.peek()).toEqual(before)
  })

  it("closes notifications the user has read, up to the read frontier", async () => {
    const c = setup()
    c.attach()
    await dmWithAnn(c)
    await c.arrive(5, message(5, 51))
    await c.arrive(5, message(5, 52))
    expect(c.fake.notifications.openTags()).toEqual([tag(5, 51), tag(5, 52)])

    await c.sidebar([ann, chatRow(5, { peerUserId: uid(1) }), dialogRow(5, { peerUserId: uid(1), readMaxId: mid(51) })])
    expect(c.fake.notifications.openTags()).toEqual([tag(5, 52)])
    expect(c.fake.notifications.closedTags).toEqual([tag(5, 51)])

    await c.sidebar([ann, chatRow(5, { peerUserId: uid(1) }), dialogRow(5, { peerUserId: uid(1), readMaxId: mid(52) })])
    expect(c.fake.notifications.openTags()).toEqual([])
  })

  it("closes a deleted message's notification, whether others are left in the chat or none", async () => {
    const c = setup()
    c.attach()
    const chat = (last?: number) => chatRow(5, { peerUserId: uid(1), ...(last ? { lastMessageId: mid(last) } : {}) })
    const dialog = dialogRow(5, { peerUserId: uid(1) })
    await c.sidebar([ann, chat(50), dialog])
    // The chat's own row may say so a moment after the feed: that is no deletion.
    await c.arrive(5, message(5, 51))
    expect(c.fake.notifications.openTags()).toEqual([tag(5, 51)])
    await c.sidebar([ann, chat(51), dialog])
    expect(c.fake.notifications.openTags()).toEqual([tag(5, 51)])
    await c.sidebar([ann, chat(50), dialog])
    expect(c.fake.notifications.openTags()).toEqual([])

    await c.arrive(5, message(5, 52))
    await c.sidebar([ann, chat(52), dialog])
    await c.sidebar([ann, chat(), dialog])
    expect(c.fake.notifications.openTags()).toEqual([])
  })

  it("leaves nothing on screen when the page goes away", async () => {
    const c = setup()
    c.attach()
    await dmWithAnn(c)
    await c.arrive(5, message(5, 51))
    c.fake.lifecycle.pageHide(false)
    expect(c.fake.notifications.openTags()).toEqual([])
  })

  it("shows the sender's photo when it is on the device, and does not wait for one that is not", async () => {
    const c = setup()
    const asked: string[] = []
    c.attach({ pictureReady: (url) => asked.push(url) > 1 })
    await c.sidebar([userRow(1, "Ann", { photoUrl: "https://media.test/ann" }), chatRow(5, { peerUserId: uid(1) }), dialogRow(5, { peerUserId: uid(1) })])
    await c.arrive(5, message(5, 51))
    await c.arrive(5, message(5, 52))
    expect(c.fake.notifications.shown.map((n) => n.icon)).toEqual([undefined, "https://media.test/ann"])
    expect(asked).toEqual(["https://media.test/ann", "https://media.test/ann"])
  })

  it("leaves a shown notification as it is when the message is edited, as the Mac does", async () => {
    const c = setup()
    c.attach()
    await dmWithAnn(c)
    await c.arrive(5, message(5, 51, "first"))
    await c.deliver({ rows: [message(5, 51, "edited", { editDate: 1_700_000_090 })] })
    expect(c.fake.notifications.shown.map((n) => n.body)).toEqual(["first"])
    expect(c.fake.notifications.openTags()).toEqual([tag(5, 51)])
  })

  it("notifies an urgent nudge even while the chat is viewed", async () => {
    const c = setup()
    c.attach()
    await dmWithAnn(c)
    c.session.workspace.open({ kind: "chat", chatId: cid(5) })
    await c.arrive(5, message(5, 51, "\u{1F6A8}", { media: { kind: "nudge" } }))
    expect(c.fake.notifications.shown.map((n) => [n.body, n.urgent])).toEqual([["\u{1F6A8} Urgent nudge", true]])
  })

  it("notifies for a chat a phone does not show: one behind the list, or in a pane there is no room for", async () => {
    const c = setup()
    const onePane = signal(false)
    c.attach({ onePane })
    await dmWithAnn(c)
    const { workspace } = c.session
    workspace.open({ kind: "chat", chatId: cid(5) })
    workspace.open({ kind: "empty" }, { intent: "newPane" })
    await c.arrive(5, message(5, 51))
    expect(c.fake.notifications.shown).toEqual([])
    onePane.set(true)
    await c.arrive(5, message(5, 52))
    expect(c.fake.notifications.shown.map((n) => n.tag)).toEqual([tag(5, 52)])
    workspace.open({ kind: "chat", chatId: cid(5) })
    await c.arrive(5, message(5, 53))
    expect(c.fake.notifications.shown).toHaveLength(1)
  })

  it("does not notify while another tab of the account shows the chat in a focused window", async () => {
    const hub = channelHub()
    const c = setup()
    c.attach({ channel: hub(), contextId: "leader" })
    await dmWithAnn(c)
    c.fake.lifecycle.setVisible(false)

    // A follower tab, visible and focused, showing chat 5.
    const panes = signal(c.session.workspace.panes.peek())
    const visible = signal(true)
    const focused = signal(true)
    const follower = createViewingTracker({ panes, visible, focused, channel: hub(), contextId: "follower" })
    c.session.workspace.open({ kind: "chat", chatId: cid(5) })
    panes.set(c.session.workspace.panes.peek())

    await c.arrive(5, message(5, 51))
    expect(c.fake.notifications.shown).toEqual([])

    focused.set(false)
    await c.arrive(5, message(5, 52))
    expect(c.fake.notifications.shown.map((n) => n.tag)).toEqual([tag(5, 52)])
    follower.dispose()
  })

  it("closes its notifications and unsubscribes the feed on dispose", async () => {
    const c = setup()
    const attachment = c.attach()
    await dmWithAnn(c)
    const feed = c.feedSub()
    await c.arrive(5, message(5, 51))
    attachment()
    expect(c.fake.notifications.openTags()).toEqual([])
    expect(c.endpoint.commands("unsubscribe").map((command) => command.sub)).toContain(feed)
    expect(() => c.feedSub()).toThrow()
  })

  it("notifies for a chat that has no subscribed window anywhere, with the rows the feed brings", async () => {
    const c = setup()
    c.attach()
    // Not in any window, not open in the sidebar: the feed carries chat, dialog and sender.
    expect(c.session.chats.resident.peek()).toEqual([])
    await c.arrive(5, message(5, 51, "are you there?"), [
      ann,
      chatRow(5, { peerUserId: uid(1) }),
      dialogRow(5, { peerUserId: uid(1), open: false }),
    ])
    expect(c.fake.notifications.shown.map((n) => [n.tag, n.title, n.body])).toEqual([[tag(5, 51), "Ann", "are you there?"]])

    // Read elsewhere: the dialog the feed brought closes it, without a sidebar row.
    await c.deliver({ rows: [dialogRow(5, { peerUserId: uid(1), open: false, readMaxId: mid(51) })] })
    expect(c.fake.notifications.openTags()).toEqual([])
  })

  it("does not notify a silent message", async () => {
    const c = setup()
    c.attach()
    await c.arrive(5, message(5, 51, "shh", { silent: true }), [ann, chatRow(5, { peerUserId: uid(1) }), dialogRow(5, { peerUserId: uid(1) })])
    expect(c.fake.notifications.shown).toEqual([])
  })

  it("follows the chat's notification mode: a mentions-only chat notifies for a mention and nothing else", async () => {
    const c = setup()
    c.attach()
    const rows = [ann, chatRow(6, { title: "Design" }), dialogRow(6, { notificationMode: "mentions" })]
    await c.arrive(6, message(6, 1, "status update"), rows)
    expect(c.fake.notifications.shown).toEqual([])
    await c.arrive(6, message(6, 2, "@team look", { mentioned: true }))
    expect(c.fake.notifications.shown.map((n) => n.tag)).toEqual([tag(6, 2)])

    // A chat set to none never notifies; the dialog's mode beats the account default.
    await c.arrive(7, message(7, 1, "x", { mentioned: true }), [chatRow(7, { title: "Muted" }), dialogRow(7, { notificationMode: "none" })])
    expect(c.fake.notifications.shown.map((n) => n.tag)).toEqual([tag(6, 2)])
  })

  it("finds the chat's dialog through ChatRow.dialogId, whatever the dialog's own ID", async () => {
    const c = setup()
    c.attach()
    // Dialog IDs are the server's own: chat 8's dialog is 80. Muted, so it must be found to stay quiet.
    const muted = [ann, chatRow(8, { title: "Ops", dialogId: did(80) }), dialogRow(80, { chatId: cid(8), notificationMode: "none" })]
    await c.arrive(8, message(8, 1, "x", { mentioned: true }), muted)
    expect(c.fake.notifications.shown).toEqual([])
    // A stray dialog row naming chat 9, seen last, is not its dialog: `dialogId` decides, not the last row seen.
    const team = [ann, chatRow(9, { title: "Team", dialogId: did(90) }), dialogRow(90, { chatId: cid(9) }), dialogRow(9, { notificationMode: "none" })]
    await c.arrive(9, message(9, 1, "hi"), team)
    expect(c.fake.notifications.shown.map((n) => n.tag)).toEqual([tag(9, 1)])
    // Reading through that dialog closes it.
    await c.deliver({ rows: [dialogRow(90, { chatId: cid(9), readMaxId: mid(1) })] })
    expect(c.fake.notifications.closedTags).toContain(tag(9, 1))
  })

  it("takes the setting of the nearest parent chat that has one when the thread has none", async () => {
    // Thread 8 of thread 7 of chat 6. The row of the message's own chat is 8.
    const shownFor = async (modes: { thread?: DialogRow["notificationMode"]; parent?: DialogRow["notificationMode"]; root?: DialogRow["notificationMode"] }, extra: Partial<MessageRow> = {}) => {
      const c = setup()
      c.attach()
      const rows = [
        ann,
        chatRow(8, { title: "Idea", parentChatId: cid(7) }),
        dialogRow(8, modes.thread ? { notificationMode: modes.thread } : {}),
        chatRow(7, { parentChatId: cid(6) }),
        dialogRow(7, modes.parent ? { notificationMode: modes.parent } : {}),
        // Its parent names the thread again: the walk still ends.
        chatRow(6, { parentChatId: cid(8) }),
        dialogRow(6, modes.root ? { notificationMode: modes.root } : {}),
      ]
      await c.arrive(8, message(8, 1, "hi", extra), rows)
      return c.fake.notifications.shown.length === 1
    }
    expect(await shownFor({})).toBe(true)
    expect(await shownFor({ parent: "none" })).toBe(false)
    expect(await shownFor({ parent: "none" }, { mentioned: true })).toBe(false)
    expect(await shownFor({ parent: "mentions" })).toBe(false)
    expect(await shownFor({ parent: "mentions" }, { mentioned: true })).toBe(true)
    expect(await shownFor({ root: "none" })).toBe(false)
    // The nearest one wins, the thread's own first.
    expect(await shownFor({ parent: "all", root: "none" })).toBe(true)
    expect(await shownFor({ thread: "all", parent: "none" })).toBe(true)
    expect(await shownFor({ thread: "none", parent: "all" })).toBe(false)
  })

  describe("a reply to a message that is not on the device, in a chat that notifies for mentions", () => {
    const mentionsOnly = [ann, chatRow(6, { title: "Team" }), dialogRow(6, { notificationMode: "mentions" })]
    const mine = message(6, 2, "mine", { fromId: ME, out: true })
    const reply = message(6, 60, "yes", { replyToMessageId: mid(2) })

    it("notifies when the message arrives and is the user's", async () => {
      const c = setup()
      c.attach()
      await c.arrive(6, reply, mentionsOnly)
      expect(c.fake.notifications.shown).toEqual([])
      // Others in the meantime are not held up.
      await c.arrive(5, message(5, 51), [chatRow(5, { peerUserId: uid(1) }), dialogRow(5, { peerUserId: uid(1) })])
      expect(c.fake.notifications.shown.map((n) => n.tag)).toEqual([tag(5, 51)])
      await c.deliver({ rows: [mine] })
      expect(c.fake.notifications.shown.map((n) => n.tag)).toEqual([tag(5, 51), tag(6, 60)])
    })

    it("notifies in a thread on the user's message, once that message arrives", async () => {
      const c = setup()
      c.attach()
      const rows = [...mentionsOnly, chatRow(8, { parentChatId: cid(6), parentMessageId: mid(2) }), dialogRow(8)]
      await c.arrive(8, message(8, 1, "hi"), rows)
      expect(c.fake.notifications.shown).toEqual([])
      await c.deliver({ rows: [mine] })
      expect(c.fake.notifications.shown.map((n) => n.tag)).toEqual([tag(8, 1)])
    })

    it("stays quiet when the message is somebody else's, and when it comes too late", async () => {
      const c = setup()
      c.attach()
      await c.arrive(6, reply, mentionsOnly)
      await c.deliver({ rows: [message(6, 2, "ann's own")] })
      await c.arrive(6, message(6, 61, "again", { replyToMessageId: mid(3) }))
      c.fake.clock.advance(AUTHOR_WAIT_MS)
      await c.deliver({ rows: [message(6, 3, "mine too", { fromId: ME, out: true })] })
      expect(c.fake.notifications.shown).toEqual([])
    })

    it("stays quiet when the reply was read while its message was on the way", async () => {
      const c = setup()
      c.attach()
      await c.arrive(6, reply, mentionsOnly)
      await c.deliver({ rows: [dialogRow(6, { notificationMode: "mentions", readMaxId: mid(60) })] })
      await c.deliver({ rows: [mine] })
      expect(c.fake.notifications.shown).toEqual([])
    })
  })

  it("finds no dialog for a chat row without dialogId: no guess from a dialog row seen elsewhere (the account's settings apply)", async () => {
    const c = setup()
    c.attach()
    // The session's `dialogFor` reads `ChatRow.dialogId` only (no index of every dialog row); the core
    // sets it on every chat row and a core of another protocol never serves this UI.
    const legacy = { kind: "chat" as const, id: cid(6), title: "Legacy" }
    await c.arrive(6, message(6, 1, "x", { mentioned: true }), [ann, legacy, dialogRow(6, { notificationMode: "none" })])
    expect(c.fake.notifications.shown.map((n) => n.tag)).toEqual([tag(6, 1)])
  })

  it("keeps a notification open when the core drops its entry from the feed", async () => {
    const c = setup()
    c.attach()
    await dmWithAnn(c)
    await c.arrive(5, message(5, 51))
    const feed = c.feedSub()
    // Released after 300 s, or pushed out past the limit: the list loses it.
    await c.deliver({ lists: [{ sub: feed, keys: [] }] })
    expect(c.fake.notifications.openTags()).toEqual([tag(5, 51)])
    expect(c.attachment?.controller.openTags()).toEqual([tag(5, 51)])
  })

  it("does not notify twice for an entry replayed after a resync", async () => {
    const c = setup()
    c.attach()
    await dmWithAnn(c)
    await c.arrive(5, message(5, 51))
    const feed = c.feedSub()
    // A gap: the client asks for a resync and the core answers with a snapshot
    // whose feed still lists message 51, now with 52 after it.
    c.endpoint.patch({ base: c.endpoint.patch({ rows: [] }).revision + 5 })
    await c.flush()
    expect(c.endpoint.commands("resync")).toHaveLength(1)
    const rows = [ann, chatRow(5, { peerUserId: uid(1) }), dialogRow(5, { peerUserId: uid(1) }), message(5, 51), message(5, 52)]
    c.endpoint.deliver({
      kind: "snapshot",
      snapshot: {
        revision: 100,
        rows,
        lists: [{ sub: feed, keys: [message(5, 51), message(5, 52)].map(rowKeyOf) }],
        resources: [],
        settled: [],
      },
    })
    await c.flush()
    expect(c.fake.notifications.shown.map((n) => n.tag)).toEqual([tag(5, 51), tag(5, 52)])
  })
})

describe("reaction notifications", () => {
  const mine = message(6, 40, "Ship it", { fromId: ME, out: true })
  const team = (extra: Partial<DialogRow> = {}) => [ann, mine, chatRow(6, { title: "Team", lastMessageId: mid(40) }), dialogRow(6, { readMaxId: mid(40), ...extra })]
  const liked = { chatId: cid(6), messageId: mid(40), userId: uid(1), emoji: "\u{1F44D}" }
  const likedTag = "chat_6_reaction_40_1_\u{1F44D}"

  it("shows one for a reaction to the user's message, and a click opens that message", async () => {
    const c = setup()
    c.attach()
    await c.react([liked], team())
    expect(c.fake.notifications.shown).toEqual([
      {
        tag: likedTag,
        title: "Team",
        body: 'Ann reacted \u{1F44D} to "Ship it"',
        group: "chat_6",
        silent: false,
        urgent: false,
        url: "/c/6/m/40",
        data: { kind: "message", chatId: "6", messageId: "40", userId: ME },
      },
    ])
    c.fake.notifications.click(likedTag)
    expect(c.session.workspace.focusedDestination.peek()).toEqual({ kind: "message", chatId: cid(6), messageId: mid(40) })
  })

  it("follows the setting, the chat's mode, and what is on screen", async () => {
    const shown = async (settings: NotificationSettings, dialog: Partial<DialogRow> = {}, viewing = false) => {
      const c = setup()
      c.attach({ settings })
      if (viewing) c.session.workspace.open({ kind: "chat", chatId: cid(6) })
      await c.react([liked], team(dialog))
      return c.fake.notifications.shown.length === 1
    }
    expect(await shown({})).toBe(true)
    expect(await shown({ reactions: () => false })).toBe(false)
    expect(await shown({ globalMode: () => "none" })).toBe(false)
    expect(await shown({ globalMode: () => "mentions" })).toBe(true)
    expect(await shown({}, { notificationMode: "none" })).toBe(false)
    expect(await shown({}, {}, true)).toBe(false)
  })

  it("shows in the leading tab only", async () => {
    const c = setup({ role: "follower" })
    c.attach()
    await c.react([liked], team())
    c.role.set("leader")
    await c.react([liked])
    expect(c.fake.notifications.shown).toEqual([])
  })

  it("does not show the same reaction twice when it is taken back and given again", async () => {
    const c = setup()
    c.attach()
    await c.react([liked], team())
    await c.react([])
    await c.react([liked])
    expect(c.fake.notifications.shown).toHaveLength(1)
    await c.react([liked, { ...liked, emoji: "\u{1F389}" }])
    expect(c.fake.notifications.shown).toHaveLength(2)
  })

  it("closes once the reactions are seen, here or elsewhere, though the message was read long ago", async () => {
    const c = setup()
    c.attach()
    await c.react([liked], team({ unreadReactionsCount: 0 }))
    await c.deliver({ rows: [dialogRow(6, { readMaxId: mid(40), unreadReactionsCount: 1 })] })
    expect(c.fake.notifications.openTags()).toEqual([likedTag])
    await c.deliver({ rows: [dialogRow(6, { readMaxId: mid(40), unreadReactionsCount: 0 })] })
    expect(c.fake.notifications.openTags()).toEqual([])
  })

  it("leaves an unread message of the chat on screen when only the reaction was seen", async () => {
    const c = setup()
    c.attach()
    const { notifications } = c.fake.platform
    if (!notifications.available) throw new Error("no notifications")
    // The chat has one notification: closing its newest takes the others with it, withdrawing it shows them again.
    const close = vi.spyOn(notifications, "close")
    const withdraw = vi.spyOn(notifications, "withdraw")
    await c.arrive(6, message(6, 60), team())
    await c.react([liked])
    await c.deliver({ rows: [dialogRow(6, { readMaxId: mid(40), unreadReactionsCount: 1 })] })
    await c.deliver({ rows: [dialogRow(6, { readMaxId: mid(40), unreadReactionsCount: 0 })] })
    expect(c.fake.notifications.openTags()).toEqual([tag(6, 60)])
    expect(close).not.toHaveBeenCalled()
    expect(withdraw.mock.calls).toEqual([[likedTag]])
  })

  it("closes when the chat is read further", async () => {
    const c = setup()
    c.attach()
    await c.react([liked], team())
    await c.deliver({ rows: [dialogRow(6, { readMaxId: mid(41) })] })
    expect(c.fake.notifications.openTags()).toEqual([])
  })
})

describe("notification buttons", () => {
  const button = (actionId: string, text: string, extra: Partial<MessageActionButton> = {}): MessageActionButton => ({
    actionId,
    text,
    style: "default",
    action: { kind: "callback" },
    ...extra,
  })
  /** A chat with a bot, whose message 51 came with these buttons. */
  const fromBot = async (actions: MessageActionButton[], bot = true) => {
    const c = setup({ notificationButtons: 4 })
    c.attach()
    await c.sidebar([
      userRow(1, "Deployer", { bot }),
      chatRow(5, { peerUserId: uid(1) }),
      dialogRow(5, { peerUserId: uid(1), unreadCount: 1 }),
    ])
    await c.arrive(5, message(5, 51, "Deploy?", { actions: [actions] }))
    return c
  }
  const labels = (c: Context) => c.fake.notifications.shown.at(-1)?.actions?.map(({ label }) => label)
  const notice = (c: Context) => c.fake.notifications.shown.find((each) => each.tag === `${tag(5, 51)}.notice`)

  it("are a bot's own that need no second step, three at most, and Reply", async () => {
    const c = await fromBot([
      button("a", " Approve "),
      button("b", "Delete", { confirm: { title: "Sure?" } }),
      button("c", "Site", { action: { kind: "openUrl", url: "https://example.com" } }),
      button("a", "Approve again"),
      button("d", "Later"),
      button("e", "\u{1F680}".repeat(80)),
      button("f", "Fourth"),
    ])
    expect(labels(c)).toEqual(["Approve", "Later", `${"\u{1F680}".repeat(63)}…`, "Reply"])
  })

  it("are only Reply for a person's message", async () => {
    expect(labels(await fromBot([button("a", "Approve")], false))).toEqual(["Reply"])
  })

  it("press a bot's button without opening the chat, and show its answer", async () => {
    const c = await fromBot([button("yes", "Approve")])
    c.fake.notifications.click(tag(5, 51), "bot:yes")
    expect(c.intent("invokeAction").intent).toEqual({ kind: "invokeAction", chatId: cid(5), messageId: mid(51), actionId: "yes" })
    expect(c.session.workspace.focusedDestination.peek().kind).toBe("empty")
    await c.settle("invokeAction", { answer: { kind: "alert", title: "Done", text: "Deployed" } })
    expect(notice(c)).toMatchObject({ title: "Deployer", body: "Done\nDeployed", silent: true, url: "/c/5/m/51" })
    // A click on it opens the chat.
    c.fake.notifications.click(`${tag(5, 51)}.notice`)
    expect(c.session.workspace.focusedDestination.peek()).toEqual({ kind: "message", chatId: cid(5), messageId: mid(51) })
  })

  it("say when a press did not go through, or may not have", async () => {
    const refused = await fromBot([button("yes", "Approve")])
    refused.fake.notifications.click(tag(5, 51), "bot:yes")
    await refused.settle("invokeAction", { status: "rejected", reason: "offline" })
    expect(notice(refused)?.body).toBe("Couldn’t send “Approve”. Open the chat to try again.")

    const unknown = await fromBot([button("yes", "Approve")])
    unknown.fake.notifications.click(tag(5, 51), "bot:yes")
    await unknown.settle("invokeAction", { status: "uncertain" })
    expect(notice(unknown)?.body).toBe("Your answer may not have been sent. Open the chat to check.")
  })

  it("send what was typed as a reply, and mark the message read", async () => {
    const c = await fromBot([])
    c.fake.notifications.click(tag(5, 51), "reply", "  see **this**  ")
    expect(c.intent("sendText").intent).toMatchObject({
      chatId: cid(5),
      text: "see this",
      entities: [{ type: "bold", offset: 4, length: 4 }],
      replyToMessageId: mid(51),
    })
    expect(c.session.workspace.focusedDestination.peek().kind).toBe("empty")
    await c.settle("sendText", { status: "accepted" })
    expect(c.intent("markRead").intent).toMatchObject({ chatId: cid(5), maxId: mid(51) })
    expect(notice(c)).toBeUndefined()
  })

  it("keep a reply that could not be sent on screen", async () => {
    const c = await fromBot([])
    c.fake.notifications.click(tag(5, 51), "reply", "on it")
    await c.settle("sendText", { status: "rejected", reason: "storageFull" })
    expect(notice(c)?.body).toBe("Couldn’t send “on it”. Open the chat to try again.")
    expect(c.endpoint.commands("intent").some(({ intent }) => intent.kind === "markRead")).toBe(false)
    // Opening the chat brings it back: after what its draft holds, as a reply.
    expect(c.intent("saveDraft").intent).toMatchObject({ chatId: cid(5), text: "on it", unseen: { from: "" } })
    expect(c.session.drafts.leftReplies.get(cid(5))).toBe(mid(51))
  })

  it("a click on what the worker could not send puts it in the chat's draft", async () => {
    const c = await fromBot([])
    const { notifications } = c.fake.platform
    if (!notifications.available) throw new Error("no notifications")
    const data = { kind: "message", chatId: "5", messageId: "51", userId: ME, unsent: "**on** it" }
    notifications.show({ tag: "left", title: "Deployer", data })
    c.fake.notifications.click("left")
    expect(c.intent("saveDraft").intent).toMatchObject({ chatId: cid(5), text: "**on** it", unseen: { from: "" } })
    expect(c.session.drafts.leftReplies.get(cid(5))).toBe(mid(51))
    expect(c.session.workspace.focusedDestination.peek()).toEqual({ kind: "message", chatId: cid(5), messageId: mid(51) })
  })

  it("open the chat with the reply set where the notification has no field", async () => {
    const c = await fromBot([])
    c.fake.notifications.click(tag(5, 51), "reply")
    expect(c.session.workspace.focusedDestination.peek()).toEqual({ kind: "message", chatId: cid(5), messageId: mid(51) })
    // For the composer that opens with the chat.
    expect(c.session.drafts.leftReplies.get(cid(5))).toBe(mid(51))
  })

  it("that only some may press wait to hear whether the bot is the user's", async () => {
    const gated = [button("yes", "Approve", { requiredGrant: "approve" })]
    const own = await fromBot(gated)
    expect(own.fake.notifications.shown).toEqual([])
    await own.settle("listBots", { bots: [{ userId: uid(1), name: "Deployer" }] })
    expect(labels(own)).toEqual(["Approve", "Reply"])
    // Known from here on.
    await own.arrive(5, message(5, 52, "Again?", { actions: [gated] }))
    expect(labels(own)).toEqual(["Approve", "Reply"])
    expect(own.fake.notifications.shown).toHaveLength(2)

    const other = await fromBot(gated)
    await other.settle("listBots", { bots: [] })
    expect(labels(other)).toEqual(["Reply"])

    const slow = await fromBot(gated)
    slow.fake.clock.advance(OWNER_WAIT_MS)
    await slow.flush()
    expect(labels(slow)).toEqual(["Reply"])
  })

  it("are left out where the browser shows none, without asking anything", async () => {
    const c = setup()
    c.attach()
    await c.sidebar([userRow(1, "Deployer", { bot: true }), chatRow(5, { peerUserId: uid(1) }), dialogRow(5, { peerUserId: uid(1) })])
    await c.arrive(5, message(5, 51, "Deploy?", { actions: [[button("yes", "Approve", { requiredGrant: "owner" })]] }))
    expect(c.fake.notifications.shown).toHaveLength(1)
    expect(c.fake.notifications.shown[0]).not.toHaveProperty("actions")
    expect(c.endpoint.commands("intent")).toEqual([])
  })

  it.each([["bot:yes"], ["reply", "on it"]])("leave no notice of a press that ends with the sign-out: %s", async (id, typed?: string) => {
    const c = await fromBot([button("yes", "Approve")])
    c.fake.notifications.click(tag(5, 51), id, typed)
    c.attachment?.()
    c.session.dispose()
    await c.flush()
    expect(notice(c)).toBeUndefined()
    expect(c.endpoint.commands("intent").some(({ intent }) => intent.kind === "saveDraft")).toBe(false)
  })

  it("leave no notice behind when the page goes", async () => {
    const c = await fromBot([])
    c.fake.notifications.click(tag(5, 51), "reply", "on it")
    await c.settle("sendText", { status: "rejected", reason: "storageFull" })
    c.fake.lifecycle.pageHide(false)
    expect(c.fake.notifications.openTags()).toEqual([])
  })
})

describe("the switch", () => {
  const person = (storage = memoryStorage(), account = signal<UserID | undefined>(ME), options: { granted?: boolean; answer?: "granted" | "denied" } = {}) => {
    const fake = createFakePlatform({ notificationPermission: options.granted ? "granted" : "default", ...(options.answer ? { permissionAnswer: options.answer } : {}) })
    return { fake, storage, account, choice: new NotificationSwitch({ notifications: fake.platform.notifications, account, storage }) }
  }

  it("is off until it is turned on, also where the browser already allows notifications", async () => {
    const { choice, fake, storage } = person(undefined, undefined, { granted: true })
    expect([choice.chosen.peek(), choice.on.peek()]).toEqual([false, false])
    await choice.turnOn()
    expect([choice.chosen.peek(), choice.on.peek()]).toEqual([true, true])
    expect(fake.notifications.permissionRequests).toBe(0)
    expect(storage.data.get(NOTIFICATIONS_STORAGE_KEY)).toBe(ME)
    expect(person(storage, undefined, { granted: true }).choice.on.peek()).toBe(true)
    choice.turnOff()
    expect(choice.on.peek()).toBe(false)
    expect(storage.data.size).toBe(0)
  })

  it("asks the browser as it is turned on, and stays off when refused", async () => {
    const yes = person()
    await yes.choice.turnOn()
    expect(yes.fake.notifications.permissionRequests).toBe(1)
    expect(yes.choice.on.peek()).toBe(true)
    const no = person(undefined, undefined, { answer: "denied" })
    await no.choice.turnOn()
    expect([no.choice.chosen.peek(), no.choice.permission.peek()]).toEqual([false, "denied"])
    expect(no.storage.data.size).toBe(0)
  })

  it("is not on for the next account", async () => {
    const { choice, account, storage } = person(undefined, undefined, { granted: true })
    await choice.turnOn()
    account.set(undefined)
    expect(choice.chosen.peek()).toBe(false)
    account.set(uid(8))
    expect(choice.chosen.peek()).toBe(false)
    expect(person(storage, signal<UserID | undefined>(uid(8)), { granted: true }).choice.on.peek()).toBe(false)
  })

  it("follows another tab, and clearing the site's storage", () => {
    const { choice } = person(undefined, undefined, { granted: true })
    choice.storageChanged({ key: "inline.preferences", newValue: ME })
    expect(choice.on.peek()).toBe(false)
    choice.storageChanged({ key: NOTIFICATIONS_STORAGE_KEY, newValue: ME })
    expect(choice.on.peek()).toBe(true)
    choice.storageChanged({ key: null, newValue: null })
    expect(choice.on.peek()).toBe(false)
  })

  it("lasts as long as the page when storage throws", async () => {
    const denied = () => {
      throw new Error("denied")
    }
    const fake = createFakePlatform()
    const choice = new NotificationSwitch({ notifications: fake.platform.notifications, account: signal(ME), storage: { getItem: denied, setItem: denied, removeItem: denied } })
    expect(choice.on.peek()).toBe(false)
    await choice.turnOn()
    expect(choice.on.peek()).toBe(true)
    choice.turnOff()
    expect(choice.on.peek()).toBe(false)
  })

  it("shows nothing while off, asks nothing, and brings no old messages or reactions once on", async () => {
    const c = setup()
    const enabled = signal(false)
    c.attach({ enabled })
    await dmWithAnn(c)
    await c.arrive(5, message(5, 51))
    await c.react(
      [{ chatId: cid(6), messageId: mid(40), userId: uid(1), emoji: "\u{1F44D}" }],
      [message(6, 40, "mine", { fromId: ME, out: true }), chatRow(6, { lastMessageId: mid(40) }), dialogRow(6)],
    )
    // This one waits for the message it answers, which comes once the switch is on.
    await c.arrive(7, message(7, 60, "yes", { replyToMessageId: mid(2) }), [chatRow(7), dialogRow(7, { notificationMode: "mentions" })])
    expect(c.fake.notifications.shown).toEqual([])
    expect(c.fake.notifications.permissionRequests).toBe(0)
    enabled.set(true)
    await c.deliver({ rows: [message(7, 2, "mine", { fromId: ME, out: true })] })
    expect(c.fake.notifications.shown).toEqual([])
    await c.arrive(5, message(5, 52))
    expect(c.fake.notifications.shown.map((n) => n.tag)).toEqual([tag(5, 52)])
  })

  it("closes what is on screen at once when it is turned off", async () => {
    const c = setup()
    const enabled = signal(true)
    c.attach({ enabled })
    await dmWithAnn(c)
    await c.arrive(5, message(5, 51))
    expect(c.fake.notifications.openTags()).toEqual([tag(5, 51)])
    enabled.set(false)
    expect(c.fake.notifications.openTags()).toEqual([])
    expect(c.attachment?.controller.openTags()).toEqual([])
  })

  it("holds for a message that waited to hear who owns its bot, and not for what came of a press", async () => {
    const c = setup({ notificationButtons: 4 })
    const enabled = signal(true)
    c.attach({ enabled })
    const action = (id: string, extra: Partial<MessageActionButton> = {}): MessageActionButton => ({ actionId: id, text: id, action: { kind: "callback" }, ...extra }) as MessageActionButton
    await c.arrive(5, message(5, 51, "Deploy?", { actions: [[action("yes")]] }), [
      userRow(1, "Deployer", { bot: true }),
      chatRow(5, { peerUserId: uid(1) }),
      dialogRow(5, { peerUserId: uid(1), unreadCount: 1 }),
    ])
    c.fake.notifications.click(tag(5, 51), "bot:yes")
    await c.arrive(5, message(5, 52, "Again?", { actions: [[action("no", { requiredGrant: "owner" })]] }))
    enabled.set(false)
    await c.settle("listBots", { bots: [] })
    await c.settle("invokeAction", { status: "rejected", reason: "offline" })
    expect(c.fake.notifications.shown.map((n) => n.tag)).toEqual([tag(5, 51), `${tag(5, 51)}.notice`])
  })
})
