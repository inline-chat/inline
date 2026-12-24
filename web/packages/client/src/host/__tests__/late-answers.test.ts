/**
 * The server answers calls side by side with what it pushes. An answer is as
 * old as the moment it was asked for: what this device heard or did since is
 * newer, and stays when the answer comes.
 */
import { type RpcResult, type ServerProtocolMessage } from "@inline-chat/protocol/core"
import { rowKey, type ChatRow, type DialogRow, type Intent, type RosterResource } from "@inline/core-protocol"
import { chatId, messageId, spaceId, userId } from "@inline/ids"
import { afterEach, describe, expect, it } from "vitest"
import { DbObjectKind } from "../../database/models"
import { chatPeer } from "../../testing/server-model/protocol"
import { ModelHost } from "./model-host"

const plan = chatId(10)

let mh: ModelHost
afterEach(() => mh.dispose())

/** The device has two chats, and what `more` adds. Subscription 2 is the sidebar. */
const boot = async ({ more, ...options }: { online?: boolean; more?: () => void } = {}) => {
  mh = new ModelHost({ host: { sessionCatalog: true } })
  for (const [id, name] of [[2n, "Ada"], [3n, "Bo"], [4n, "Cy"]] as const) mh.model.addUser(id, name)
  mh.model.addSpace(50n, "Work")
  mh.model.addSpaceMember(50n, 2n)
  mh.model.addSpaceMember(50n, 3n)
  for (const id of [10n, 11n]) {
    mh.model.addChat({ id, title: `Chat ${id}`, participants: [2n, 3n] })
    mh.model.requireDialog(id).open = true
    mh.model.postMessage({ chatId: id, fromId: 2n, text: "one" })
  }
  more?.()
  await mh.seedDisk([{ kind: DbObjectKind.Space, id: spaceId(50), name: "Work", creator: false, date: 1 }])
  await mh.start(options)
  mh.ui.subscribeTo(2, { kind: "sidebar", mode: "all" })
  await mh.synced()
}

const goOnline = () => mh.ui.post({ kind: "signal", signal: { kind: "online", online: true } })
const listed = () => mh.ui.rows(2).map((row) => (row as DialogRow).chatId).sort()
const dialog = () => mh.ui.rows(2).find((row) => (row as DialogRow).chatId === plan) as DialogRow
const people = () => mh.ui.list(3).map((key) => key.split(":").at(-1)).sort()

/** `change` happens while the answer to what is asked is on its way. `right` holds once it is here, and after a reconnect. */
const overtaken = async (
  answerTo: RpcResult["result"]["oneofKind"],
  ask: () => void,
  change: () => void,
  right: () => void,
) => {
  const answer = mh.late(answerTo)
  ask()
  await mh.until(answer.held, "asked")
  change()
  await mh.time.advance(1_000)
  await answer.arrive()
  await mh.synced()
  right()
  await mh.reconnect()
  right()
}

describe("while a chat is being opened", () => {
  const opened = async (change: () => void, right: () => void) => {
    await boot()
    await overtaken("getChat", () => mh.ui.subscribeTo(3, { kind: "chat", chatId: plan }), change, right)
  }
  const doing = (intent: Intent) => () => mh.intent("tx", intent)

  it("a message pinned in it stays pinned", () =>
    opened(
      () => mh.model.setPinned(10n, 1n, true),
      () => expect((mh.ui.state.rows.get(rowKey("chat", plan)) as ChatRow).pinnedMessageIds).toEqual(["1"]),
    ))

  it("it keeps the name it is given, also when nothing had happened in it before", async () => {
    await boot({ more: () => mh.model.addChat({ id: 12n, title: "Untitled", participants: [2n] }) })
    await overtaken(
      "getChat",
      () => mh.ui.subscribeTo(3, { kind: "chat", chatId: chatId(12) }),
      () => mh.model.renameChat(12n, "Launch"),
      () => expect((mh.ui.state.rows.get(rowKey("chat", chatId(12))) as ChatRow).title).toBe("Launch"),
    )
  })

  it("a mention read on another device does not come back", async () => {
    let mentions = 1
    await boot()
    const handle = mh.model.handleRpc.bind(mh.model)
    mh.model.handleRpc = (session, method, input) => {
      const outcome = handle(session, method, input)
      if ("result" in outcome && outcome.result.oneofKind === "getChat") {
        outcome.result.getChat.dialog!.unreadMentionsCount = mentions
      }
      return outcome
    }
    await overtaken(
      "getChat",
      () => mh.ui.subscribeTo(3, { kind: "chat", chatId: plan }),
      () => {
        mentions = 0
        mh.model.recordForAccount({
          oneofKind: "unreadActivity",
          unreadActivity: {
            peerId: chatPeer(10n),
            unreadMentionsCount: 0,
            unreadReactionsCount: 0,
            unreadMentionIds: [],
            unreadReactionIds: [],
            clearedMessageIds: [1n],
          },
        })
      },
      () => expect(dialog().unreadMentionsCount ?? 0).toBe(0),
    )
  })

  it("it stays marked when it was marked unread on another device", () =>
    opened(
      () => void mh.model.markUnreadOnOtherDevice(10n),
      () => expect(dialog().unreadMark).toBe(true),
    ))

  it("it stays archived when it was archived here", () =>
    opened(doing({ kind: "setDialogArchived", chatId: plan, archived: true }), () => expect(listed()).toEqual(["11"])))

  it("it stays closed when it was closed here", () =>
    opened(doing({ kind: "setDialogOpen", chatId: plan, open: false }), () => expect(dialog().open).toBe(false)))

  it("it is closed, as the answer says, and marked unread, as it was here meanwhile", async () => {
    await boot()
    // Closed long ago on another device, in a part of the history the server does not keep.
    mh.model.requireDialog(10n).open = false
    await overtaken(
      "getChat",
      () => mh.ui.subscribeTo(3, { kind: "chat", chatId: plan }),
      doing({ kind: "markUnread", chatId: plan }),
      () => expect(dialog()).toMatchObject({ open: false, unreadMark: true }),
    )
  })

  it("it is archived, as the answer says, also before a close made here is answered", async () => {
    await boot()
    mh.model.requireDialog(10n).archived = true
    const closed = mh.late("updateDialogOpen")
    mh.intent("tx", { kind: "setDialogOpen", chatId: plan, open: false })
    await mh.until(closed.held, "closed")
    mh.ui.subscribeTo(3, { kind: "chat", chatId: plan })
    await mh.time.advance(1_000)
    expect(listed()).toEqual(["11"])
    await closed.arrive()
    await mh.synced()
    expect(listed()).toEqual(["11"])
  })

  it("it does not come back when the account was taken out of it", () =>
    opened(
      () => mh.model.removeSelf(10n),
      () => expect(listed()).toEqual(["11"]),
    ))
})

it("a chat the account is taken out of while the chat list is on its way does not come back", async () => {
  await boot({ online: false })
  await overtaken("getChats", goOnline, () => mh.model.removeSelf(10n), () => expect(listed()).toEqual(["11"]))
})

describe("a list of people has who came and went while it was on its way", () => {
  const complete = () => expect(mh.ui.state.resources.get(3) as RosterResource).toMatchObject({ complete: true, loading: false })

  it.each([
    ["joins", 4n, true, ["1", "2", "3", "4"]],
    ["leaves", 3n, false, ["1", "2"]],
  ] as const)("of a chat somebody %s", async (_what, person, member, now) => {
    await boot()
    await overtaken(
      "getChatParticipants",
      () => mh.ui.subscribeTo(3, { kind: "chatParticipants", chatId: plan }),
      () => mh.model.setParticipant(10n, person, member),
      () => {
        complete()
        expect(people()).toEqual(now)
      },
    )
  })

  it.each([
    ["joins", () => mh.model.addSpaceMember(50n, 4n), 4],
    ["leaves", () => mh.model.removeSpaceMember(50n, 3n), 2],
  ] as const)("of a space somebody %s", async (_what, change, count) => {
    await boot()
    await overtaken(
      "getSpaceMembers",
      () => mh.ui.subscribeTo(3, { kind: "spaceMembers", spaceId: spaceId(50) }),
      change,
      () => {
        complete()
        expect(people()).toHaveLength(count)
      },
    )
  })
})

describe("a page of what the account missed", () => {
  it("does not bring somebody back whom this device removed meanwhile", async () => {
    await boot({ online: false })
    mh.ui.subscribeTo(3, { kind: "chatParticipants", chatId: plan })
    mh.model.setParticipant(10n, 4n, true)
    await overtaken(
      "getUpdates",
      goOnline,
      () => mh.intent("tx", { kind: "removeChatParticipant", chatId: plan, userId: userId(4) }),
      () => expect(people()).toEqual(["1", "2", "3"]),
    )
  })

  it("does not mark a chat unread again that this device read meanwhile", async () => {
    await boot({ online: false })
    mh.model.markUnreadOnOtherDevice(10n)
    await overtaken(
      "getUpdates",
      goOnline,
      () => mh.intent("tx", { kind: "markRead", chatId: plan, maxId: messageId(1) }),
      () => expect(dialog()).toMatchObject({ unreadMark: false, unreadCount: 0 }),
    )
  })
})

describe("a page of the account's history, and a notice that came before it", () => {
  it("are taken in that order, also when notices wait for the disk", async () => {
    await boot()
    // Another device marks the chat as unread and reads it. Both notices are late, and the read's never comes.
    const notices: ServerProtocolMessage[] = []
    mh.endpoint.interceptor = ({ message }) => {
      notices.push(message)
      return "drop"
    }
    mh.model.markUnreadOnOtherDevice(10n)
    mh.model.readOnOtherDevice(10n, 1n)
    const page = mh.late("getUpdates")
    mh.model.setOpen(11n, false)
    await mh.until(page.held, "asked")

    const saved = mh.disk.holdWrites()
    for (let count = 1; count <= 20; count += 1) mh.model.setArchived(11n, count % 2 === 1)
    await mh.time.settle()
    await mh.transport.deliver(notices[0]!)
    await page.arrive()
    await mh.time.settle()
    saved()
    await mh.synced()
    expect(dialog()).toMatchObject({ unreadMark: false, unreadCount: 0 })
  })
})

describe("a chat marked as read", () => {
  const post = (text: string) => void mh.model.postMessage({ chatId: 10n, fromId: 2n, text })
  /** The messages pushed from now on wait until this is called. */
  const holdMessages = () => {
    const late: ServerProtocolMessage[] = []
    mh.endpoint.interceptor = ({ kind, message }) => {
      if (kind !== "push" || message.body.oneofKind !== "message" || message.body.message.payload.oneofKind !== "update") return "deliver"
      if (message.body.message.payload.update.updates[0]?.update.oneofKind !== "newMessage") return "deliver"
      late.push(message)
      return "drop"
    }
    return async () => {
      for (const message of late) await mh.transport.deliver(message)
    }
  }

  it("stays read as far as another device has read it, past what has come here", async () => {
    await boot()
    const messages = holdMessages()
    post("two")
    post("three")
    mh.model.readOnOtherDevice(10n, 3n)
    await mh.time.advance(20)
    expect(dialog().readMaxId).toBe("3")
    const answer = mh.late("readMessages")
    mh.intent("read", { kind: "readAll", chatId: plan })
    await mh.until(answer.held, "asked")
    expect(dialog()).toMatchObject({ readMaxId: "3", unreadCount: 0 })
    await messages()
    await answer.arrive()
    await mh.final("read")
    await mh.synced()
    expect(dialog()).toMatchObject({ readMaxId: "3", unreadCount: 0 })
  })

  it("in part, has the right count also when somebody writes before the answer comes", async () => {
    await boot({ more: () => ["two", "three"].forEach(post) })
    await overtaken(
      "readMessages",
      () => mh.intent("tx", { kind: "markRead", chatId: plan, maxId: messageId(2) }),
      () => post("four"),
      () => expect(dialog().unreadCount).toBe(2),
    )
  })

  it("in part, has the right count also when the newest message was announced and is not here yet", async () => {
    await boot({ more: () => void (["two", "three"].forEach(post), (mh.model.requireDialog(10n).open = false)) })
    const messages = holdMessages()
    post("four")
    await mh.time.advance(20)
    expect(dialog()).toMatchObject({ open: true, unreadCount: 4 })
    const answer = mh.late("readMessages")
    mh.intent("tx", { kind: "markRead", chatId: plan, maxId: messageId(3) })
    await mh.until(answer.held, "asked")
    await messages()
    await mh.time.advance(1_000)
    await answer.arrive()
    await mh.synced()
    expect(dialog()).toMatchObject({ readMaxId: "3", unreadCount: 1 })
  })

  it("in part, has the right count also when what was missed in it is too long to read, and a copy from before comes", async () => {
    await boot({ more: () => post("two") })
    mh.ui.post({ kind: "signal", signal: { kind: "online", online: false } })
    await mh.time.advance(1_000)
    post("three")
    mh.model.pruneJournal("chat:10", mh.model.bucketSeq("chat:10"))
    const copy = mh.late("getChat")
    goOnline()
    await mh.until(copy.held, "asked")
    mh.intent("read", { kind: "markRead", chatId: plan, maxId: messageId(2) })
    await mh.final("read")
    await copy.arrive()
    await mh.synced()
    expect(dialog()).toMatchObject({ readMaxId: "2", unreadCount: 1 })
  })

  it("is not read up to a message that is still being sent", async () => {
    await boot({ online: false })
    mh.intent("send", { kind: "sendText", chatId: plan, clientKey: "601", text: "mine" })
    await mh.until(() => mh.ui.result("send")?.status === "accepted", "accepted")
    const before = dialog().readMaxId
    mh.intent("read", { kind: "readAll", chatId: plan })
    await mh.until(() => mh.ui.result("read")?.status === "accepted", "accepted")
    expect(dialog()).toMatchObject({ unreadCount: 0 })
    expect(dialog().readMaxId).toBe(before)
    goOnline()
    await mh.final("read")
    await mh.synced()
    expect(dialog()).toMatchObject({ readMaxId: String(mh.model.requireDialog(10n).readMaxId), unreadCount: 0 })
  })
})

describe("a page of the account's history that is asked for before a change made here, and comes after it", () => {
  /** The next page with a record of what these tests change. */
  const latePage = () =>
    mh.late(
      "getUpdates",
      (result) =>
        result.oneofKind === "getUpdates" &&
        result.getUpdates.updates.some(({ update }) =>
          ["dialogArchived", "chatOpen", "markAsUnread", "updateReadMaxId"].includes(update.oneofKind ?? ""),
        ),
    )
  let made = 0
  const change = async (intent: Intent) => {
    const tx = `change ${(made += 1)}`
    mh.intent(tx, intent)
    await mh.final(tx)
  }
  const archive = (archived: boolean): Intent => ({ kind: "setDialogArchived", chatId: plan, archived })
  const shown = () => [...mh.ui.rows(2), ...mh.ui.rows(4)].find((row) => (row as DialogRow).chatId === plan) as DialogRow
  /** The page comes, and what is here is what the server has, then and after a reconnect. */
  const settled = async (page: ReturnType<typeof latePage>, right: () => void) => {
    await page.arrive()
    await mh.synced()
    right()
    await mh.reconnect()
    right()
  }
  const start = async (more?: () => void) => {
    await boot(more ? { more } : {})
    mh.ui.subscribeTo(4, { kind: "sidebar", mode: "archived" })
    await mh.synced()
  }
  /** Away for a moment. The page asked for on the way back is late. */
  const back = async (meanwhile: () => void = () => {}) => {
    const page = latePage()
    const reconnected = mh.transport.disconnect("away")
    meanwhile()
    await reconnected
    await mh.until(page.held, "asked for the page")
    return page
  }

  it("leaves a chat archived that another device had taken out before", async () => {
    await start(() => (mh.model.requireDialog(10n).archived = true))
    const page = await back(() => mh.model.setArchived(10n, false))
    await change(archive(true))
    await settled(page, () => expect(shown().archived).toBe(true))
  })

  it("leaves a chat closed that another device had closed and opened before", async () => {
    await start()
    const page = await back(() => {
      mh.model.setOpen(10n, false)
      mh.model.setOpen(10n, true)
    })
    await change({ kind: "setDialogOpen", chatId: plan, open: false })
    await settled(page, () => expect(shown().open).toBe(false))
  })

  it("does not take a chat out of the archive again that this device had taken out the last time", async () => {
    await start()
    await change(archive(true))
    await mh.time.advance(3_600_000)
    await change(archive(false))
    const page = await back()
    await change(archive(true))
    await settled(page, () => expect(shown().archived).toBe(true))
  })

  it("nor when every read of the page is overtaken by the next change", async () => {
    await start(() => (mh.model.requireDialog(10n).archived = true))
    let page = await back(() => mh.model.setArchived(10n, false))
    for (const archived of [true, false]) {
      await change(archive(archived))
      const next = latePage()
      await page.arrive()
      await mh.until(next.held, "read again")
      page = next
    }
    await change(archive(true))
    await settled(page, () => expect(shown().archived).toBe(true))
  })

  it("nor does it use up what the server gives out: what another device does next still comes", async () => {
    await start()
    let page = await back(() => mh.model.markUnreadOnOtherDevice(10n))
    for (const archived of [true, false]) {
      await change(archive(archived))
      const next = latePage()
      await page.arrive()
      await mh.until(next.held, "asked for more")
      page = next
    }
    // The last one is lost with the connection.
    await mh.transport.disconnect("dropped")
    mh.model.setArchived(11n, true)
    await mh.until(() => !listed().includes(chatId(11)), "archived here too", 5_000)
  })

  it("nor when it was all done in one go, and the page is the one that tells the order", async () => {
    await start()
    const page = latePage()
    mh.intent("in", archive(true))
    mh.intent("out", archive(false))
    await mh.until(page.held, "asked for the page")
    await change(archive(true))
    await settled(page, () => expect(shown().archived).toBe(true))
  })

  it("leaves a chat in the list that somebody wrote in since", async () => {
    await start()
    const page = latePage()
    mh.intent("out", archive(false))
    mh.intent("in", archive(true))
    await mh.until(page.held, "asked for the page")
    mh.model.postMessage({ chatId: 10n, fromId: 2n, text: "two" })
    await mh.time.advance(1_000)
    await settled(page, () => expect(shown().archived).toBe(false))
  })

  it.each<[what: string, unread: boolean]>([
    ["marked unread, read, and marked unread again", true],
    ["read, marked unread, and read again", false],
  ])("%s", async (_what, unread) => {
    await start()
    const set = (value: boolean) => change(value ? { kind: "markUnread", chatId: plan } : { kind: "readAll", chatId: plan })
    await set(unread)
    await mh.time.advance(3_600_000)
    await set(!unread)
    const page = await back()
    await set(unread)
    await settled(page, () => expect(shown().unreadMark).toBe(unread))
  })
})

describe("a chat marked unread here while offline, and read on another device before", () => {
  it("stays marked, also when the read comes first", async () => {
    await boot({ online: false })
    mh.model.readOnOtherDevice(10n, 1n)
    mh.intent("tx", { kind: "markUnread", chatId: plan })
    const answer = mh.late("markAsUnread")
    goOnline()
    await mh.until(answer.held, "sent")
    await mh.time.advance(1_000)
    const right = () => expect(dialog()).toMatchObject({ unreadMark: true, unreadCount: 0 })
    right()
    await answer.arrive()
    await mh.synced()
    right()
    await mh.reconnect()
    right()
  })
})

describe("a read on another device that comes ahead of a deletion from before it", () => {
  it("leaves the messages after it, also when they came with a page of what was missed", async () => {
    await boot({ online: false })
    for (const text of ["two", "three", "four"]) mh.model.postMessage({ chatId: 10n, fromId: 2n, text })
    goOnline()
    await mh.synced()
    mh.transport.hold()
    mh.model.deleteMessages(10n, [4n])
    mh.model.readOnOtherDevice(10n, 2n)
    await mh.until(() => mh.transport.held().length === 2, "pushed")
    await mh.transport.release([1, 0])
    await mh.synced()
    const right = () => expect(dialog()).toMatchObject({ unreadCount: 1 })
    right()
    await mh.reconnect()
    right()
  })
})

describe("a change made here, and another one of the same thing", () => {
  const chat = () => mh.ui.state.rows.get(rowKey("chat", plan)) as ChatRow | undefined
  const post = () => void mh.model.postMessage({ chatId: 10n, fromId: 2n, text: "two" })
  const cases: [what: string, mine: Intent, answer: RpcResult["result"]["oneofKind"], theirs: () => void, last: { mine: () => void; theirs: () => void }][] = [
    [
      "closed here, and somebody writes in it",
      { kind: "setDialogOpen", chatId: plan, open: false },
      "updateDialogOpen",
      post,
      { mine: () => expect(dialog().open).toBe(false), theirs: () => expect(dialog()).toMatchObject({ open: true, unreadCount: 2 }) },
    ],
    [
      "archived here, and somebody writes in it",
      { kind: "setDialogArchived", chatId: plan, archived: true },
      "updateDialogArchived",
      post,
      { mine: () => expect(listed()).toEqual(["11"]), theirs: () => expect(listed()).toEqual(["10", "11"]) },
    ],
    [
      "closed here, and marked unread on another device",
      { kind: "setDialogOpen", chatId: plan, open: false },
      "updateDialogOpen",
      () => void mh.model.markUnreadOnOtherDevice(10n),
      {
        mine: () => expect(dialog()).toMatchObject({ open: false, unreadMark: true }),
        theirs: () => expect(dialog()).toMatchObject({ open: false, unreadMark: true }),
      },
    ],
    [
      "marked unread here, and read on another device",
      { kind: "markUnread", chatId: plan },
      "markAsUnread",
      () => mh.model.readOnOtherDevice(10n, 1n),
      { mine: () => expect(dialog().unreadMark).toBe(true), theirs: () => expect(dialog().unreadMark).toBe(false) },
    ],
    [
      "read here, and marked unread on another device",
      { kind: "markRead", chatId: plan, maxId: messageId(1) },
      "readMessages",
      () => void mh.model.markUnreadOnOtherDevice(10n),
      { mine: () => expect(dialog().unreadMark).toBe(false), theirs: () => expect(dialog().unreadMark).toBe(true) },
    ],
    [
      "pinned here, and unpinned by somebody",
      { kind: "pinMessage", chatId: plan, messageId: messageId(1) },
      "pinMessage",
      () => void mh.model.setPinned(10n, 1n, false),
      { mine: () => expect(chat()?.pinnedMessageIds).toEqual(["1"]), theirs: () => expect(chat()?.pinnedMessageIds ?? []).toEqual([]) },
    ],
  ]

  it.each(cases)("%s: the other one was last, and the answer comes after it", async (_what, mine, answer, theirs, last) => {
    await boot()
    mh.ui.subscribeTo(3, { kind: "chat", chatId: plan })
    await mh.synced()
    await overtaken(answer, () => mh.intent("tx", mine), theirs, last.theirs)
  })

  it.each(cases)("%s: this one was last, and the other is heard of after it was made", async (_what, mine, _answer, theirs, last) => {
    await boot()
    mh.ui.subscribeTo(3, { kind: "chat", chatId: plan })
    await mh.synced()
    mh.transport.hold()
    theirs()
    mh.intent("tx", mine)
    await mh.time.advance(1_000)
    await mh.transport.release()
    await mh.synced()
    last.mine()
    await mh.reconnect()
    last.mine()
  })
})

/** The server works on calls side by side. What it says of a chat can be from before a change made here first. */
describe("calls made here at once, where the server takes the second first", () => {
  it.each<[what: string, first: Intent, answer: RpcResult["result"]["oneofKind"], unreadMark: boolean]>([
    ["marked unread and closed", { kind: "markUnread", chatId: plan }, "markAsUnread", true],
    ["read and closed", { kind: "markRead", chatId: plan, maxId: messageId(1) }, "readMessages", false],
  ])("%s", async (_what, first, answerTo, unreadMark) => {
    await boot()
    if (!unreadMark) mh.model.markUnreadOnOtherDevice(10n)
    await mh.synced()
    mh.endpoint.sideBySide = true
    const answer = mh.late(answerTo)
    mh.intent("first", first)
    mh.intent("second", { kind: "setDialogOpen", chatId: plan, open: false })
    await mh.until(answer.held, "asked")
    await mh.time.advance(1_000)
    const right = () => expect(dialog()).toMatchObject({ open: false, unreadMark })
    right()
    await answer.arrive()
    await mh.synced()
    right()
    await mh.reconnect()
    right()
  })

  it("marked unread and opened", async () => {
    await boot()
    mh.endpoint.sideBySide = true
    const answer = mh.late("markAsUnread")
    mh.intent("first", { kind: "markUnread", chatId: plan })
    mh.ui.subscribeTo(3, { kind: "chat", chatId: plan })
    await mh.until(answer.held, "asked")
    await mh.time.advance(1_000)
    const right = () => expect(dialog().unreadMark).toBe(true)
    right()
    await answer.arrive()
    await mh.synced()
    right()
    await mh.reconnect()
    right()
  })
})

describe("changes of a chat that wait for each other", () => {
  const archived = (value: boolean): Intent => ({ kind: "setDialogArchived", chatId: plan, archived: value })
  const mode = (value: "none" | "all"): Intent => ({ kind: "setDialogNotifications", chatId: plan, mode: value })
  const opened: Intent = { kind: "setDialogOpen", chatId: plan, open: true }
  const read: Intent = { kind: "markRead", chatId: plan, maxId: messageId(1) }
  const cases: [what: string, changes: Intent[], field: keyof DialogRow, value: unknown][] = [
    ["opened, then archived", [opened, archived(true)], "archived", true],
    ["archived, then taken back out", [archived(true), archived(false)], "archived", false],
    ["opened, then muted", [opened, mode("none")], "notificationMode", "none"],
    ["muted, then not", [mode("none"), mode("all")], "notificationMode", "all"],
    ["read, then marked unread again", [read, { kind: "markUnread", chatId: plan }], "unreadMark", true],
  ]

  it.each(cases)("%s: the answer to the first shows nothing older for a moment", async (_what, changes, field, value) => {
    // Read as far as it goes and marked unread, so that reading it only takes the mark away.
    const more = () => void (mh.model.readOnOtherDevice(10n, 1n), mh.model.markUnreadOnOtherDevice(10n))
    await boot({ online: false, more })
    mh.ui.subscribeTo(4, { kind: "sidebar", mode: "archived" })
    changes.forEach((intent, index) => mh.intent(`${index}`, intent))
    await mh.until(() => changes.every((_, index) => mh.ui.result(`${index}`)?.status === "accepted"), "accepted")
    const from = mh.ui.patches.length
    mh.endpoint.sideBySide = true
    goOnline()
    await mh.final(`${changes.length - 1}`)
    await mh.synced()
    const seen = mh.ui.patches
      .slice(from)
      .flatMap(({ rows }) => rows.flatMap((change) => ("row" in change && change.row.kind === "dialog" && change.row.chatId === plan ? [change.row] : [])))
    expect(seen.map((row) => row[field])).toEqual(seen.map(() => value))
    expect(([...mh.ui.rows(2), ...mh.ui.rows(4)].find((row) => (row as DialogRow).chatId === plan) as DialogRow)[field]).toBe(value)
  })
})

describe("a message sent here, whose answer comes late", () => {
  const send = () => mh.intent("tx", { kind: "sendText", chatId: plan, clientKey: "501", text: "mine" })

  it("leaves nothing of a chat the account was taken out of meanwhile", async () => {
    await boot()
    await overtaken("sendMessage", send, () => mh.model.removeSelf(10n), () => expect(listed()).toEqual(["11"]))
    expect(await mh.disk.count("message")).toBe(1)
  })

  it("does not bring the message back when it was deleted on another device meanwhile", async () => {
    await boot()
    mh.ui.subscribeTo(3, { kind: "chatWindow", chatId: plan, anchor: "latest" })
    await mh.synced()
    await overtaken("sendMessage", send, () => void mh.model.deleteMessages(10n, [2n]), () => expect(mh.ui.list(3)).toHaveLength(1))
    expect(await mh.disk.count("message")).toBe(2)
  })

  it("nor when sync had brought the message, and its deletion is still waiting for the disk", async () => {
    await boot()
    mh.ui.subscribeTo(3, { kind: "chatWindow", chatId: plan, anchor: "latest" })
    await mh.synced()
    const answer = mh.late("sendMessage")
    send()
    await mh.until(answer.held, "sent")
    mh.model.postMessage({ chatId: 10n, fromId: 2n, text: "two" })
    await mh.synced()
    const written = mh.disk.holdWrites()
    mh.model.renameChat(11n, "Plans")
    mh.model.deleteMessages(10n, [2n])
    await mh.time.settle()
    await answer.arrive()
    await mh.time.settle()
    written()
    await mh.synced()
    expect(mh.ui.list(3)).toHaveLength(2)
    expect(await mh.disk.count("message")).toBe(3)
  })
})

/** A mark and a read are pushed ahead of their records, with no place in the account's history. The records come later. */
describe("a chat marked unread on another device, then read there", () => {
  const markedThenRead = () => {
    mh.model.markUnreadOnOtherDevice(10n)
    mh.model.postMessage({ chatId: 10n, fromId: 2n, text: "two" })
    mh.model.readOnOtherDevice(10n, 2n)
  }
  const read = () => expect(dialog()).toMatchObject({ unreadMark: false, unreadCount: 0 })

  it("stays read when the records come", async () => {
    await boot()
    markedThenRead()
    await mh.synced()
    read()
    mh.model.setOpen(11n, false)
    await mh.synced()
    read()
    await mh.reconnect()
    read()
  })

  it("is read on a new sign-in", async () => {
    mh = new ModelHost({ host: { sessionCatalog: true } })
    mh.model.addUser(2n, "Ada")
    mh.model.addChat({ id: 10n, title: "Plan", participants: [2n] })
    mh.model.requireDialog(10n).open = true
    mh.model.postMessage({ chatId: 10n, fromId: 2n, text: "one" })
    markedThenRead()
    await mh.start()
    mh.ui.subscribeTo(2, { kind: "sidebar", mode: "all" })
    await mh.until(() => mh.ui.list(2).length === 1, "listed")
    await mh.time.advance(10_000)
    await mh.synced()
    read()
  })
})
