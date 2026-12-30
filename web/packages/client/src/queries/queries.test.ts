import {
  applyPatch,
  applySnapshot,
  createProtocolState,
  rowKey,
  type CoreMessage,
  type CoreResource,
  type Patch,
} from "@inline/core-protocol"
import { MessageEntity_Type } from "@inline-chat/protocol/core"
import { chatId, dialogId, inlineId, messageId, spaceId, userId, type ChatID } from "@inline/ids"
import { describe, expect, it } from "vitest"
import { Db } from "../database"
import { DbObjectKind, messageKey, MessageSendingStatus, type Chat, type Dialog, type DialogFolder, type Message } from "../database/models"
import { computeQuery, type QueryAccount, type QueryEnv } from "./compute"
import { QueryContext } from "./context"
import { diffList, plainEqual } from "./diff"
import { entitiesFromProtocol, entitiesToProtocol, messageRow } from "./rows"
import { sidebarTree, sortSidebar, type SidebarEntry } from "./sidebar"
import { CommittedView } from "./view"

const dialog = (id: number, extra: Partial<Dialog> = {}): Dialog => ({
  kind: DbObjectKind.Dialog,
  id: dialogId(id),
  chatId: chatId(Math.abs(id)),
  ...extra,
})

const entry = (id: number, extra: Partial<Dialog> = {}, activity = 0): SidebarEntry => ({
  dialog: dialog(id, extra),
  chat: undefined,
  activity,
})

const order = (entries: SidebarEntry[]) => entries.map((item) => Number(item.dialog.id))

describe("sidebar order (Mac rules)", () => {
  it("puts pinned first by pinnedOrder, then inbox by order, ties by dialog ID descending", () => {
    const entries = [
      entry(1, { open: true, order: "b" }),
      entry(2, { open: true, order: "a" }),
      entry(3, { open: true }),
      entry(4, { open: true }),
      entry(5, { pinned: true, pinnedOrder: "z" }),
      entry(6, { pinned: true, pinnedOrder: "m" }),
      entry(7, { pinned: true }),
      entry(8, { open: false }),
    ]
    expect(order(sortSidebar(entries, "inbox", undefined))).toEqual([6, 5, 7, 2, 1, 4, 3])
  })

  it("puts a chat just opened where the server will, on top of the open ones, before it answers", () => {
    const entries = [
      entry(1, { open: true, order: "V" }),
      entry(2, { pinned: true, pinnedOrder: "V" }),
      entry(3, { open: true, order: "~local:4" }),
      entry(4, { open: true, order: "~local:10" }),
      entry(5, { pinned: true, pinnedOrder: "~local:pinned:5" }),
    ]
    expect(order(sortSidebar(entries, "inbox", undefined))).toEqual([2, 5, 4, 3, 1])
  })

  it("orders all and archived by activity, and filters by mode, space and hidden", () => {
    const entries = [
      entry(1, { open: true }, 10),
      entry(2, {}, 30),
      entry(3, { archived: true }, 50),
      entry(4, { chatListHidden: true }, 99),
      entry(5, {}, 30),
      entry(6, { pinned: true }, 1),
      entry(7, { spaceId: spaceId(9) }, 40),
    ]
    expect(order(sortSidebar(entries, "all", undefined))).toEqual([6, 7, 5, 2, 1])
    expect(order(sortSidebar(entries, "archived", undefined))).toEqual([3])
    expect(order(sortSidebar(entries, "all", spaceId(9)))).toEqual([7])
  })
})

describe("the inbox by recent activity (the Mac's Recent Activity)", () => {
  const folder = (id: number, extra: Partial<DialogFolder> = {}): DialogFolder => ({ kind: DbObjectKind.DialogFolder, id: inlineId(id), order: "m", ...extra })
  const thread = (id: number, parent: number, activity: number): SidebarEntry => ({
    ...entry(id, { open: true }, activity),
    chat: { kind: DbObjectKind.Chat, id: chatId(id), parentChatId: chatId(parent) } as Chat,
  })
  const listed = (entries: SidebarEntry[], folders: DialogFolder[] = []) =>
    sidebarTree(sortSidebar(entries, "inbox", undefined, true), folders, true).map(({ key }) => key.replace("folder:", "F").replace("dialog:", ""))

  it("has the newest message first, below the pinned chats in their own order", () => {
    const entries = [
      entry(1, { open: true, order: "a" }, 10),
      entry(2, { open: true, order: "b" }, 30),
      entry(3, { open: true, order: "~local:9" }, 20),
      entry(4, { pinned: true, pinnedOrder: "a" }, 1),
      entry(5, { pinned: true, pinnedOrder: "b" }, 99),
      entry(6, {}, 50),
    ]
    expect(listed(entries)).toEqual(["4", "5", "2", "3", "1"])
  })

  it("moves a chat up for a message in a thread under it, and keeps the folders in order above the chats", () => {
    const entries = [
      entry(1, { open: true, order: "a" }, 40),
      entry(2, { open: true, order: "b" }, 10),
      thread(3, 2, 20),
      thread(4, 2, 50),
      entry(5, { open: true, folderId: inlineId(8), order: "a" }, 5),
      entry(6, { open: true, folderId: inlineId(8), order: "b" }, 60),
    ]
    expect(listed(entries, [folder(9, { order: "z" }), folder(8, { order: "c" })])).toEqual(["F8", "6", "5", "F9", "2", "4", "3", "1"])
  })
})

describe("the inbox as a tree (Mac rules)", () => {
  const folder = (id: number, extra: Partial<DialogFolder> = {}): DialogFolder => ({ kind: DbObjectKind.DialogFolder, id: inlineId(id), order: "m", ...extra })
  const inFolder = (id: number) => ({ open: true, folderId: inlineId(id) }) satisfies Partial<Dialog>
  const reply = (id: number, parent: number, extra: Partial<Dialog> = { open: true }): SidebarEntry => ({
    ...entry(id, extra),
    chat: { kind: DbObjectKind.Chat, id: chatId(id), parentChatId: chatId(parent) } as Chat,
  })
  /** Each row as its number, a folder as "F" and its number, with the row it is under before a ">". */
  const tree = (entries: SidebarEntry[], folders: DialogFolder[] = []) => {
    const short = (key: string) => key.replace("folder:", "F").replace("dialog:", "")
    return sidebarTree(sortSidebar(entries, "inbox", undefined), folders).map(({ key, parent }) => (parent ? `${short(parent)}>` : "") + short(key))
  }

  it("puts the folders among the chats by their order, pinned ones among the pinned, each with its chats below it", () => {
    const entries = [
      entry(1, { open: true, order: "b" }),
      entry(2, { open: true, order: "y" }),
      entry(3, { ...inFolder(7), order: "n" }),
      entry(4, { ...inFolder(7), order: "mb" }),
      entry(5, { ...inFolder(8), order: "a" }),
      entry(6, { pinned: true, pinnedOrder: "c" }),
    ]
    const folders = [folder(7), folder(8, { order: "zz", pinnedOrder: "b" }), folder(9, { order: "z" })]
    expect(tree(entries, folders)).toEqual(["F8", "F8>5", "6", "1", "F7", "F7>4", "F7>3", "2", "F9"])
  })

  it("orders the chats of a folder by their place in it alone, pinned or not", () => {
    const entries = [
      entry(1, { ...inFolder(7), order: "n" }),
      entry(2, { ...inFolder(7), order: "p", pinned: true, pinnedOrder: "a" }),
      entry(3, { ...inFolder(7), order: "~local:4" }),
      entry(4, { ...inFolder(7) }),
    ]
    expect(tree(entries, [folder(7, { pinnedOrder: "b" })])).toEqual(["F7", "F7>3", "F7>1", "F7>2", "F7>4"])
  })

  it("leaves a chat whose folder is not known where its own order is", () => {
    expect(tree([entry(1, { ...inFolder(7), order: "b" }), entry(2, { open: true, order: "a" })])).toEqual(["2", "1"])
  })

  it("puts a reply thread under the chat it is in, and one of a thread below that", () => {
    const entries = [entry(1, { open: true, order: "b" }), reply(2, 1, { open: true, order: "a" }), reply(3, 2, { open: true, order: "z" }), entry(4, { open: true, order: "c" })]
    expect(tree(entries)).toEqual(["1", "1>2", "2>3", "4"])
  })

  it("nests a thread under a pinned chat, and leaves a pinned one of a chat that is not pinned by itself", () => {
    expect(tree([entry(1, { pinned: true, pinnedOrder: "a" }), reply(2, 1, { open: true, order: "a" }), reply(3, 1, { pinned: true, pinnedOrder: "b" })])).toEqual(["1", "1>3", "1>2"])
    expect(tree([entry(1, { open: true, order: "a" }), reply(2, 1, { pinned: true, pinnedOrder: "b" })])).toEqual(["2", "1"])
  })

  it("puts a thread in its own folder rather than under its chat, and without its chat by itself", () => {
    expect(tree([entry(1, { open: true, order: "b" }), reply(2, 1, { ...inFolder(7), order: "n" }), reply(3, 5)], [folder(7)])).toEqual(["1", "F7", "F7>2", "3"])
  })

  it("lists every chat once when threads are in each other", () => {
    expect(tree([reply(1, 2, { open: true, order: "a" }), reply(2, 1, { open: true, order: "b" }), reply(3, 1, { open: true, order: "c" })])).toEqual(["1", "1>3", "2"])
  })

  it("keeps chats just opened on top of the folders, the last one first", () => {
    const entries = [entry(3, { open: true, order: "~local:4" }), entry(4, { open: true, order: "~local:10" }), entry(5, { open: true, order: "b" })]
    expect(tree(entries, [folder(7, { order: "A" })])).toEqual(["4", "3", "F7", "5"])
  })
})

describe("list diff", () => {
  it("emits one splice over the changed span, or nothing", () => {
    const keys = ["a", "b", "c", "d"].map((id) => rowKey("dialog", id))
    expect(diffList(1, keys, keys)).toBeNull()
    expect(diffList(1, undefined, keys)).toEqual({ sub: 1, op: "replace", keys })
    const moved = [keys[2]!, keys[0]!, keys[1]!, keys[3]!]
    expect(diffList(1, keys, moved)).toEqual({
      sub: 1,
      op: "splice",
      index: 0,
      remove: 3,
      insert: [keys[2], keys[0], keys[1]],
    })
    const reversed = keys.slice().reverse()
    expect(diffList(1, keys, reversed)).toEqual({ sub: 1, op: "replace", keys: reversed })
    const appended = [...keys, rowKey("dialog", "e")]
    expect(diffList(1, keys, appended)).toEqual({
      sub: 1,
      op: "splice",
      index: 4,
      remove: 0,
      insert: [rowKey("dialog", "e")],
    })
    const removed = [keys[0]!, keys[3]!]
    const change = diffList(1, keys, removed)
    expect(change).toEqual({ sub: 1, op: "splice", index: 1, remove: 2, insert: [] })
  })

  it("compares plain data structurally", () => {
    expect(plainEqual({ a: [1, { b: 2 }] }, { a: [1, { b: 2 }] })).toBe(true)
    expect(plainEqual({ a: 1 }, { a: 1, b: undefined })).toBe(false)
    expect(plainEqual([1], { 0: 1 })).toBe(false)
  })
})

describe("rows", () => {
  it("maps entities both ways", () => {
    const protocol = {
      entities: [
        {
          type: MessageEntity_Type.MENTION,
          offset: 0n,
          length: 3n,
          entity: { oneofKind: "mention" as const, mention: { userId: 8n } },
        },
        {
          type: MessageEntity_Type.TEXT_URL,
          offset: 4n,
          length: 2n,
          entity: { oneofKind: "textUrl" as const, textUrl: { url: "https://inline.chat" } },
        },
      ],
    }
    const rows = entitiesFromProtocol(protocol)
    expect(rows).toEqual([
      { type: "mention", offset: 0, length: 3, userId: "8" },
      { type: "textUrl", offset: 4, length: 2, url: "https://inline.chat" },
    ])
    expect(entitiesToProtocol(rows)).toEqual(protocol)
  })

  it("carries the detail of group, thread-title, bot, agent and math entities", () => {
    const rows = [
      { type: "mention" as const, offset: 0, length: 1, userId: userId(8), agentId: "3" },
      { type: "groupMention" as const, offset: 1, length: 1, groupId: "4" },
      { type: "threadTitle" as const, offset: 2, length: 1, spaceId: spaceId(5), title: "Plan" },
      { type: "botCommand" as const, offset: 3, length: 1, botUserId: userId(6) },
      { type: "math" as const, offset: 4, length: 1, display: true },
    ]
    expect(entitiesFromProtocol(entitiesToProtocol(rows))).toEqual(rows)
  })

  it("keys a local send by its client key and hides its temporary ID", () => {
    const message: Message = {
      kind: DbObjectKind.Message,
      id: messageKey(chatId(5), messageId(-12)),
      messageId: messageId(-12),
      randomId: 99n,
      chatId: chatId(5),
      fromId: userId(7),
      message: "hi",
      out: true,
      date: 3,
      status: MessageSendingStatus.Sending,
    }
    expect(messageRow(message, "99", userId(7))).toEqual({
      kind: "message",
      id: "5:r99",
      chatId: "5",
      clientKey: "99",
      fromId: "7",
      out: true,
      date: 3,
      text: "hi",
      state: "sending",
    })
  })
})

describe("QueryContext", () => {
  const core: CoreResource = {
    kind: "core",
    phase: "ready",
    connection: "connected",
    storage: "memory",
    buildId: "b",
  }

  const setup = () => {
    const db = new Db({ autoHydrate: false })
    const view = new CommittedView()
    const collected: Parameters<QueryContext["publish"]>[1][number][] = []
    db.subscribeToResidentChanges((batch) => {
      view.apply(batch)
      collected.push(...batch.changes)
    })
    const account: QueryAccount = {
      view,
      userId: userId(7),
      windowKeys: () => [],
      windowAtLatest: () => true,
      clientKeyFor: (message) => message.randomId?.toString(),
      windowState: () => ({ loading: "none", hasOlder: false }),
      draftFor: () => ({ key: "chat:1", draft: undefined }),
    }
    const env: QueryEnv = { core, account }
    const messages: CoreMessage[] = []
    const failures: unknown[] = []
    const context = new QueryContext((message) => messages.push(message), (error) => failures.push(error))
    /** Changes committed since the last call. */
    const changes = () => collected.splice(0)
    return { db, env, messages, failures, context, changes }
  }

  const addDialog = (db: Db, id: ChatID, title: string, date: number) => {
    db.insert({ kind: DbObjectKind.Chat, id, title, date })
    db.insert({ kind: DbObjectKind.Dialog, id: dialogId(id), chatId: id, open: true })
  }

  it("opens with a snapshot, then patches only what changed with contiguous revisions", () => {
    const { db, env, messages, context, changes } = setup()
    addDialog(db, chatId(1), "One", 10)
    addDialog(db, chatId(2), "Two", 20)
    context.subscribe(1, { kind: "sidebar", mode: "all" }, {}, true)
    context.subscribe(2, { kind: "user", userId: userId(9) }, {}, true)
    context.publish(env, [], false)
    expect(messages).toHaveLength(1)
    expect(messages[0]?.kind).toBe("snapshot")

    changes()
    db.update({ kind: DbObjectKind.Chat, id: chatId(1), title: "One!", date: 30 })
    context.publish(env, changes(), false)
    const patch = (messages[1] as { patch: Patch }).patch
    expect(patch.base).toBe(1)
    expect(patch.revision).toBe(2)
    // The chat row changed and the order flipped; the dialogs did not change.
    expect(patch.rows).toEqual([
      { op: "upsert", row: { kind: "chat", id: "1", title: "One!", lastActivityDate: 30, dialogId: "1" } },
    ])
    expect(patch.lists).toEqual([
      { sub: 1, op: "replace", keys: [rowKey("dialog", "1"), rowKey("dialog", "2")] },
    ])

    // A change no subscription depends on emits nothing.
    db.insert({ kind: DbObjectKind.User, id: userId(3), firstName: "X" })
    context.publish(env, changes(), false)
    expect(messages).toHaveLength(2)

    // Unsubscribing releases rows no other subscription holds.
    context.unsubscribe(1)
    context.publish(env, [], false)
    const release = (messages[2] as { patch: Patch }).patch
    expect(release.base).toBe(2)
    expect(release.rows.map((change) => change.op)).toEqual(["remove", "remove", "remove", "remove"])
  })

  it("holds one row per space, whichever subscription asked for it", () => {
    const { db, env, messages, context, changes } = setup()
    db.insert({ kind: DbObjectKind.Space, id: spaceId(9), name: "Work", creator: true, date: 1, photoUrl: "https://cdn/space" })
    addDialog(db, chatId(1), "One", 10)
    db.update({ kind: DbObjectKind.Chat, id: chatId(1), spaceId: spaceId(9) })
    context.subscribe(1, { kind: "spaces" }, {}, true)
    context.subscribe(2, { kind: "sidebar", mode: "all" }, {}, true)
    context.publish(env, [], false)
    const spaces = (message: CoreMessage | undefined) =>
      (message?.kind === "snapshot"
        ? message.snapshot.rows
        : message?.kind === "patch"
          ? message.patch.rows.flatMap((change) => (change.op === "upsert" ? [change.row] : []))
          : []
      ).filter((row) => row.kind === "space")
    expect(spaces(messages[0])).toEqual([
      { kind: "space", id: "9", name: "Work", creator: true, photoUrl: "https://cdn/space" },
    ])

    // A message in one of its chats recomputes the sidebar only.
    changes()
    db.update({ kind: DbObjectKind.Chat, id: chatId(1), title: "One!" })
    context.publish(env, changes(), false)
    expect(messages).toHaveLength(2)
    expect(spaces(messages[1])).toEqual([])
  })

  it("lists the inbox with the account's folders and says what each nested row is under, a space's without them", () => {
    const { db, env, messages, context, changes } = setup()
    const f = rowKey("folder", "7")
    const [one, two] = [rowKey("dialog", "1"), rowKey("dialog", "2")]
    db.insert({ kind: DbObjectKind.Space, id: spaceId(9), name: "Work", creator: true, date: 1 })
    addDialog(db, chatId(1), "One", 10)
    addDialog(db, chatId(2), "Two", 20)
    db.update({ kind: DbObjectKind.Dialog, id: dialogId(1), chatId: chatId(1), order: "a", spaceId: spaceId(9) })
    db.update({ kind: DbObjectKind.Dialog, id: dialogId(2), chatId: chatId(2), order: "c", spaceId: spaceId(9), folderId: inlineId(7) })
    const state = createProtocolState()
    const apply = () => {
      for (const message of messages.splice(0)) {
        if (message.kind === "snapshot") applySnapshot(state, message.snapshot)
        else if (message.kind === "patch") applyPatch(state, message.patch)
      }
      return { lists: [state.lists.get(1), state.lists.get(2)], parents: [state.resources.get(1), state.resources.get(2)] }
    }
    context.subscribe(1, { kind: "sidebar", mode: "inbox" }, {}, true)
    context.subscribe(2, { kind: "sidebar", mode: "inbox", spaceId: spaceId(9) }, {}, true)
    context.publish(env, changes(), false)
    // The folder is not here yet.
    expect(apply()).toEqual({ lists: [[one, two], [one, two]], parents: [{ kind: "sidebar", parents: {} }, { kind: "sidebar", parents: {} }] })

    db.insert({ kind: DbObjectKind.DialogFolder, id: inlineId(7), title: "Team", order: "b" })
    context.publish(env, changes(), false)
    expect(apply()).toEqual({ lists: [[one, f, two], [one, two]], parents: [{ kind: "sidebar", parents: { [two]: f } }, { kind: "sidebar", parents: {} }] })
    expect(state.rows.get(f)).toEqual({ kind: "folder", id: "7", title: "Team", order: "b" })
  })

  it("brings a chat with its space and the chat it answers, though no sidebar lists them", () => {
    const { db, env, messages, context } = setup()
    db.insert({ kind: DbObjectKind.Space, id: spaceId(9), name: "Work", creator: true, date: 1 })
    db.insert({ kind: DbObjectKind.User, id: userId(7), firstName: "Ana" })
    db.insert({ kind: DbObjectKind.Chat, id: chatId(1), peerUserId: userId(7) } as Chat)
    db.insert({
      kind: DbObjectKind.Chat,
      id: chatId(2),
      title: "Reply",
      spaceId: spaceId(9),
      parentChatId: chatId(1),
      parentMessageId: messageId(4),
    } as Chat)
    context.subscribe(1, { kind: "chat", chatId: chatId(2) }, {}, true)
    context.publish(env, [], false)
    const [first] = messages
    const rows = first?.kind === "snapshot" ? first.snapshot.rows : []
    expect(rows.find((row) => row.kind === "space")).toMatchObject({ id: "9", name: "Work" })
    expect(rows.find((row) => row.kind === "chat" && row.id === chatId(1))).toMatchObject({ peerUserId: "7" })
    expect(rows.find((row) => row.kind === "user")).toMatchObject({ firstName: "Ana" })
    const lists = first?.kind === "snapshot" ? first.snapshot.lists : []
    expect(lists.flatMap((list) => ("keys" in list ? list.keys : []))).toEqual([rowKey("chat", chatId(2))])
  })

  it("builds a row again only when its object changed", () => {
    const { db, env } = setup()
    db.insert({ kind: DbObjectKind.User, id: userId(3), firstName: "Ana" })
    addDialog(db, chatId(1), "One", 10)
    addDialog(db, chatId(2), "Two", 20)
    db.update({ kind: DbObjectKind.Chat, id: chatId(2), lastMsgId: messageId(5) })
    db.insert({
      kind: DbObjectKind.Message,
      id: messageKey(chatId(2), messageId(5)),
      chatId: chatId(2),
      messageId: messageId(5),
      fromId: userId(3),
      out: false,
      message: "hi",
      date: 20,
    } as Message)
    const compute = () => computeQuery({ kind: "sidebar", mode: "all" }, env).rows
    const before = compute()
    db.update({ kind: DbObjectKind.Chat, id: chatId(1), title: "One!" })
    const after = compute()
    expect([...after.keys()]).toEqual([...before.keys()])
    expect([...after.keys()].filter((key) => after.get(key) !== before.get(key))).toEqual([rowKey("chat", "1")])
  })

  it("answers the others when one query cannot be, and leaves that one empty", () => {
    const { db, env, messages, failures, context } = setup()
    addDialog(db, chatId(1), "One", 10)
    env.account!.draftFor = () => {
      throw new SyntaxError("Cannot convert x to a BigInt")
    }
    context.subscribe(1, { kind: "draft", chatId: "x" as ChatID }, {}, true)
    context.subscribe(2, { kind: "sidebar", mode: "all" }, {}, true)
    context.publish(env, [], false)
    const [first] = messages
    const lists = first?.kind === "snapshot" ? first.snapshot.lists : []
    expect(lists.map((list) => [list.sub, "keys" in list ? list.keys : undefined])).toEqual([
      [1, []],
      [2, [rowKey("dialog", "1")]],
    ])
    expect(failures).toHaveLength(1)
  })

  it("leaves a subscription out until it is ready, and settles intents in the next patch", () => {
    const { db, env, messages, context } = setup()
    addDialog(db, chatId(1), "One", 10)
    context.publish(env, [], false) // opening snapshot
    context.subscribe(1, { kind: "chat", chatId: chatId(1) }, {}, false)
    context.settle({ tx: "t", status: "accepted" })
    context.publish(env, [], false)
    const first = (messages[1] as { patch: Patch }).patch
    expect(first.rows).toEqual([])
    expect(first.settled).toEqual([{ tx: "t", status: "accepted" }])

    context.setReady(1, true)
    context.publish(env, [], false)
    const state = createProtocolState()
    state.revision = 1
    expect(applyPatch(state, first)).toBe("applied")
    expect(applyPatch(state, (messages[2] as { patch: Patch }).patch)).toBe("applied")
    expect(state.lists.get(1)).toEqual([rowKey("chat", "1")])
  })
})
