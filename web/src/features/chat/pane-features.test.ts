import type { Trigger } from "@inline/composer"
import type { ChatRow, ComposeActivity, DialogRow, Entity, FindInChatHit, QueryDescriptor, SubId, UserGroupRow, UserRow } from "@inline/core-protocol"
import { chatId as toChatId, messageId as toMessageId, userId as toUserId, type ChatID, type MessageID, type SpaceID, type UserID } from "@inline/ids"
import { computed, signal } from "@inline/reactive"
import { createManualClock, ToastQueue } from "@inline/ui"
import { AccountSession, actionHandle } from "@inline/view/features"
import { afterEach, describe, expect, it, vi } from "vitest"
import { wireSessionQuickSearch } from "../../app/quick-search-session"
import { ShellModel } from "../../app/shell-model"
import { memoryStorage } from "../../app/test-fixtures"
import { UnsavedWork } from "../../app/unsaved-work"
import { testHarness, type TestHarness } from "../chat-info/testing"
import type { SuggestFn } from "../composer/autocomplete"
import { findCommandIds } from "../find/commands"
import { createComposeReporter } from "../typing/outgoing"
import { createChatComposer } from "./chat-composer"
import { ChatFind } from "./chat-find"
import { ChatMentions } from "./chat-mentions"
import { ChatPaneModel, paneDestination, type OpenChat } from "./chat-pane-model"
import type { ConfirmRequest } from "./message-actions"

/** A lone `@`, which asks for the chat's people. */
const at: Trigger = { kind: "mention", query: "", range: { from: 0, to: 1 } }

/** A name as it appears inside a typing sentence: isolated for bidirectional text. */
const N = (name: string) => `\u2068${name}\u2069`

/**
 * What this pass mounted in the chat pane, at the pane's level, over the
 * real session, store client and the feature models (a scripted core that
 * answers chats, users, participants, compose activity and intents):
 * find in chat per chat (disposed with the
 * chat, its jump reaching the timeline and the row highlight), the
 * composer's real `@` suggestions and the notice, the header's
 * subtitle priority with typing, and this user's typing reported from the
 * composer.
 */

const me = toUserId("1")
const uid = (n: number) => toUserId(String(n))
const cid = (n: number) => toChatId(String(n))

const users: UserRow[] = [
  { kind: "user", id: uid(2), firstName: "Ada", lastName: "Lovelace", username: "ada" },
  { kind: "user", id: uid(3), firstName: "Alan", lastName: "Turing", username: "alan" },
  { kind: "user", id: uid(7), firstName: "Helper", bot: true },
]
const thread: ChatRow = { kind: "chat", id: cid(100), title: "Launch" }
const direct: ChatRow = { kind: "chat", id: cid(200), peerUserId: uid(2) }
const botChat: ChatRow = { kind: "chat", id: cid(300), peerUserId: uid(7) }

const flushAll = async (h: TestHarness) => {
  for (let i = 0; i < 4; i++) {
    await h.flush()
    for (let j = 0; j < 10; j++) await Promise.resolve()
  }
}

let h: TestHarness | undefined
afterEach(() => {
  h?.dispose()
  h = undefined
})

const setup = async () => {
  h = testHarness({ me })
  const t = h
  t.core.setUsers(users)
  for (const chat of [thread, direct, botChat]) {
    t.core.setChat(chat)
    t.client.subscribe({ kind: "chat", chatId: chat.id })
  }
  const session = new AccountSession({
    userId: me,
    token: "t",
    connect: () => ({ core: t.core.endpoint, client: t.client, close: () => {} }),
    clock: t.time,
  })
  const paneId = session.workspace.focusedPaneId.peek()
  const pane = new ChatPaneModel({
    session,
    timeZone: "UTC",
    clock: { now: () => t.time.now(), setTimeout: () => () => {} },
    frames: { request: () => () => {} },
  })
  pane.follow(paneDestination(session.workspace, paneId))
  const shell = new ShellModel({
    runtime: { storage: memoryStorage(), attachShell: () => () => {} },
    session,
    toasts: new ToastQueue({ clock: createManualClock() }),
    nextFrame: (fn) => void fn(),
  })
  const open = async (chatId: ChatID) => {
    session.workspace.open({ kind: "chat", chatId })
    await flushAll(t)
    return pane.current.peek() as OpenChat
  }
  await flushAll(t)
  return { h: t, session, paneId, pane, shell, open }
}

const subOf = (h: TestHarness, kind: QueryDescriptor["kind"]): SubId | undefined => {
  let found: SubId | undefined
  const live = new Map<SubId, QueryDescriptor>()
  for (const command of h.core.scripted.posted) {
    if (command.kind === "subscribe") live.set(command.sub, command.query)
    if (command.kind === "unsubscribe") live.delete(command.sub)
  }
  for (const [sub, query] of live) if (query.kind === kind) found = sub
  return found
}

const hit12: FindInChatHit = {
  messageId: toMessageId("12"),
  fromId: uid(2),
  date: 1_800_000_000,
  out: false,
  text: "launch day",
  ranges: [[0, 6]],
  cursor: "c1",
}

const answerFind = (s: { h: TestHarness }, hits: FindInChatHit[]) => {
  const sub = subOf(s.h, "findInChat")
  expect(sub).toBeDefined()
  s.h.core.scripted.patch({
    resources: [
      {
        sub: sub!,
        value: {
          kind: "search",
          status: "done",
          result: { kind: "findInChat", hits, hasOlder: false, hasNewer: false, indexComplete: true, truncated: false },
        },
      },
    ],
  })
}

describe("Search in Chat Info", () => {
  const findOf = (s: Awaited<ReturnType<typeof setup>>, chatId: ChatID) =>
    new ChatFind({ chatId, client: s.session.client, clock: s.h.time, jumpTo: () => {}, peekMessage: () => undefined })

  it("goes back to the chat it was opened from and opens the find bar once the chat is there", async () => {
    const s = await setup()
    await s.open(thread.id)
    const { workspace } = s.session
    const entries = () => workspace.pane(s.paneId)!.entries.length
    const before = entries()
    workspace.openInPane(s.paneId, { kind: "chatInfo", chatId: thread.id })
    s.shell.searchInChat(s.paneId, thread.id)
    expect(workspace.destination(s.paneId)).toEqual({ kind: "chat", chatId: thread.id })
    // Back, not one more page.
    expect(workspace.pane(s.paneId)!.index).toBe(before - 1)
    const find = findOf(s, thread.id)
    const unregister = s.shell.registerFind(s.paneId, find, () => null)
    await flushAll(s.h)
    expect(find.isOpen.peek()).toBe(true)
    unregister()
    find.dispose()
    // Once: the next time the chat opens it is only the chat.
    const again = findOf(s, thread.id)
    const stop = s.shell.registerFind(s.paneId, again, () => null)
    await flushAll(s.h)
    expect(again.isOpen.peek()).toBe(false)
    stop()
    again.dispose()
  })

  it("is forgotten when something else opens before the chat came", async () => {
    const s = await setup()
    const { workspace } = s.session
    workspace.open({ kind: "chatInfo", chatId: thread.id })
    s.shell.searchInChat(s.paneId, thread.id)
    expect(workspace.destination(s.paneId)).toEqual({ kind: "chat", chatId: thread.id })
    workspace.open({ kind: "newThread" })
    workspace.open({ kind: "chat", chatId: thread.id })
    const find = findOf(s, thread.id)
    const stop = s.shell.registerFind(s.paneId, find, () => null)
    await flushAll(s.h)
    expect(find.isOpen.peek()).toBe(false)
    stop()
    find.dispose()
  })
})

describe("find in chat in the pane", () => {
  it("opens on Mod+F for the focused pane's chat, and goes with the chat", async () => {
    const s = await setup()
    const chat = await s.open(thread.id)
    const jumps: MessageID[] = []
    const find = new ChatFind({
      chatId: chat.chatId,
      client: s.session.client,
      clock: s.h.time,
      jumpTo: (messageId) => {
        jumps.push(messageId)
        chat.timeline.jumpToMessage(messageId, { highlight: true })
      },
      peekMessage: () => undefined,
    })
    const unregister = s.shell.registerFind(s.paneId, find, () => null)
    expect(s.shell.findTarget.peek()).toBe(find)
    expect(find.isOpen.peek()).toBe(false)
    expect(s.session.registry.isEnabled(findCommandIds.find)).toBe(true)

    expect(s.session.registry.run(findCommandIds.find)).toBe(true)
    await flushAll(s.h)
    const { model } = find
    expect(model.chatId).toBe(thread.id)
    expect(find.isOpen.peek()).toBe(true)

    // A search, its answer, and a step: the jump reaches the timeline and the row's highlight.
    model.setText("launch")
    s.h.time.advance(120)
    await flushAll(s.h)
    answerFind(s, [hit12])
    await flushAll(s.h)
    model.setShowsResults(false)
    model.next()
    expect(jumps).toEqual([toMessageId("12")])
    expect(find.active.peek()).toEqual({ messageId: toMessageId("12"), ranges: [[0, 6]] })
    // No row in the store for it: ranges are clipped to an empty text, so the row shows none.
    expect(find.highlights.rangesFor(`${thread.id}:12`).peek()).toBeUndefined()

    // Closing clears the highlight.
    model.close()
    expect(find.active.peek()).toBeUndefined()

    // Leaving the chat disposes the model.
    unregister()
    find.dispose()
    expect(model.isOpen.peek()).toBe(false)
    expect(s.shell.findTarget.peek()).toBeUndefined()
    expect(s.session.registry.isEnabled(findCommandIds.find)).toBe(false)
  })

  it("puts the active match's ranges on its row, clipped to its text, and clears them on close", async () => {
    const s = await setup()
    const chat = await s.open(thread.id)
    const rowId = `${thread.id}:12`
    const find = new ChatFind({
      chatId: chat.chatId,
      client: s.session.client,
      clock: s.h.time,
      jumpTo: () => {},
      peekMessage: (messageId) => ({ kind: "message", id: rowId, chatId: thread.id, messageId, text: "the launch" }) as never,
    })
    const ranges = find.highlights.rangesFor(rowId)
    find.open({ seed: "launch" })
    await flushAll(s.h)
    s.h.time.advance(120)
    await flushAll(s.h)
    answerFind(s, [{ ...hit12, text: "the launch", ranges: [[4, 10], [8, 40]] }])
    await flushAll(s.h)
    const { model } = find
    expect(model.text.peek()).toBe("launch")
    model.setShowsResults(false)
    model.next()
    expect(ranges.peek()).toEqual([[4, 10]])
    find.close()
    expect(ranges.peek()).toBeUndefined()
    find.dispose()
  })
})

describe("server search", () => {
  it("find in chat asks the server in this chat too, and merges its hits with the device's by message ID", async () => {
    const s = await setup()
    const chat = await s.open(thread.id)
    const find = new ChatFind({
      chatId: chat.chatId,
      client: s.session.client,
      clock: s.h.time,
      jumpTo: () => {},
      peekMessage: () => undefined,
    })
    find.open({ seed: "launch" })
    await flushAll(s.h)
    s.h.time.advance(400)
    await flushAll(s.h)
    answerFind(s, [hit12])
    const queries = s.h.core.scripted.posted.flatMap((command) => (command.kind === "subscribe" ? [command.query] : []))
    const server = queries.filter((query) => query.kind === "searchServerMessages")
    expect(server.length).toBeGreaterThan(0)
    expect(server[0]).toMatchObject({ kind: "searchServerMessages", request: { chatId: thread.id, query: "launch" } })
    // The server holds an older match the device does not: both are listed, newest first, the device's copy kept.
    // The page request (the other one is the exact count, `countOnly`).
    let serverSub: SubId | undefined
    for (const command of s.h.core.scripted.posted) {
      if (command.kind === "subscribe" && command.query.kind === "searchServerMessages" && !command.query.request.countOnly) serverSub = command.sub
    }
    expect(serverSub).toBeDefined()
    if (serverSub !== undefined) {
      const { cursor: _cursor, ...remote12 } = hit12
      s.h.core.scripted.patch({
        resources: [
          {
            sub: serverSub,
            value: {
              kind: "remoteSearch",
              status: "done",
              result: { kind: "messages", chatId: thread.id, hits: [remote12, { ...remote12, messageId: toMessageId("4"), text: "launch plan" }] },
            },
          },
        ],
      })
    }
    await flushAll(s.h)
    const { model } = find
    expect(model.hits.peek().map((hit) => [hit.messageId, hit.remote === true])).toEqual([
      [toMessageId("12"), false],
      [toMessageId("4"), true],
    ])
    find.dispose()
  })

  it("a jump to a server hit the device has not loaded opens a window around it (`ensure { around }`)", async () => {
    const s = await setup()
    const chat = await s.open(thread.id)
    const find = new ChatFind({
      chatId: chat.chatId,
      client: s.session.client,
      clock: s.h.time,
      // The pane's: the timeline brings the message into view, asking the core for its window when it is not loaded.
      jumpTo: (messageId) => chat.timeline.jumpToMessage(messageId, { highlight: true }),
      peekMessage: () => undefined,
    })
    find.open({ seed: "launch" })
    await flushAll(s.h)
    s.h.time.advance(400)
    await flushAll(s.h)
    answerFind(s, [])
    let serverSub: SubId | undefined
    for (const command of s.h.core.scripted.posted) {
      if (command.kind === "subscribe" && command.query.kind === "searchServerMessages" && !command.query.request.countOnly) serverSub = command.sub
    }
    const { cursor: _cursor, ...remote } = hit12
    s.h.core.scripted.patch({
      resources: [
        {
          sub: serverSub!,
          value: { kind: "remoteSearch", status: "done", result: { kind: "messages", chatId: thread.id, hits: [{ ...remote, messageId: toMessageId("4") }] } },
        },
      ],
    })
    await flushAll(s.h)
    const { model } = find
    expect(model.hits.peek().map((hit) => hit.remote === true)).toEqual([true])
    model.setShowsResults(false)
    model.next()
    await flushAll(s.h)
    const window = subOf(s.h, "chatWindow")
    const ensures = s.h.core.scripted.posted.filter((command) => command.kind === "ensure" && command.sub === window)
    expect(ensures.at(-1)).toMatchObject({ kind: "ensure", range: { around: toMessageId("4") } })
    find.dispose()
  })

  it("Quick Search asks the server for people (searchUsers); its messages stay local", async () => {
    const s = await setup()
    const wiring = wireSessionQuickSearch(s.session, { clock: s.h.time })
    wiring.open()
    wiring.model.setQuery("ada")
    await flushAll(s.h)
    s.h.time.advance(400)
    await flushAll(s.h)
    const queries = s.h.core.scripted.posted.flatMap((command) => (command.kind === "subscribe" ? [command.query] : []))
    expect(queries).toContainEqual(expect.objectContaining({ kind: "searchUsers", request: expect.objectContaining({ query: "ada" }) }))
    expect(queries.some((query) => query.kind === "searchServerMessages")).toBe(false)
    wiring.dispose()
  })
})

describe("mentions in the composer", () => {
  const composerFor = (chat: OpenChat, s: Awaited<ReturnType<typeof setup>>, extra: Partial<Parameters<typeof createChatComposer>[0]> = {}) =>
    createChatComposer({
      chat,
      paneId: s.paneId,
      safeUrl: (url) => url,
      shell: s.shell,
      unsaved: new UnsavedWork(),
      focusTimeline: () => {},
      ...extra,
    })

  it("gives the composer real suggestions, asking for the chat's people at the first @", async () => {
    const s = await setup()
    s.h.core.setParticipants(thread.id, [me, uid(2), uid(3)], { complete: true })
    const chat = await s.open(thread.id)
    const mentions = new ChatMentions({
      chatId: chat.chatId,
      viewerId: me,
      client: s.session.client,
      chat: chat.model,
      notify: () => {},
    })
    const composer = composerFor(chat, s, { suggest: mentions.suggest })
    const titles = computed(() => composer.model.autocomplete.suggestions.get().map((row) => row.title))
    expect(titles.get()).toEqual([])
    expect(mentions.models.peek()).toBeUndefined()

    composer.model.composer.insertText("@")
    expect(titles.get()).toEqual([])
    await flushAll(s.h)
    expect(titles.get()).toEqual(expect.arrayContaining(["Ada Lovelace", "Alan Turing"]))
    expect(titles.get()).not.toContain("1")

    composer.model.composer.insertText("ala")
    expect(titles.get()[0]).toBe("Alan Turing")

    composer.dispose()
    mentions.dispose()
    expect(mentions.models.peek()).toBeUndefined()
  })

  it("finds people from direct chats, archived ones too, and the account's own bots, asked for with the first chat that needs them", async () => {
    const s = await setup()
    const { core } = s.h
    const grace: UserRow = { kind: "user", id: uid(4), firstName: "Grace" }
    const never: UserRow = { kind: "user", id: uid(5), firstName: "Nobody" }
    core.setUsers([...users, grace, never])
    core.setParticipants(thread.id, [me, uid(2)], { complete: true })
    core.setChat({ kind: "chat", id: cid(400), peerUserId: uid(4), lastMessageId: toMessageId("3"), lastActivityDate: 5 })
    core.setChat({ kind: "chat", id: cid(500), peerUserId: uid(5) })
    const dialog = (chat: ChatID, peerUserId: UserID, archived: boolean): DialogRow =>
      ({ kind: "dialog", id: `d${chat}` as DialogRow["id"], chatId: chat, peerUserId, archived, pinned: false, open: true, unreadCount: 0, unreadMark: false })
    core.setDialog(dialog(cid(400), uid(4), true))
    core.setDialog(dialog(cid(500), uid(5), false))
    core.intentMode = "hold"
    const chat = await s.open(thread.id)
    const people = s.shell.mentionPeople
    const mentions = new ChatMentions({ chatId: chat.chatId, viewerId: me, client: s.session.client, chat: chat.model, people, notify: () => {} })
    // Nothing before the first `@`.
    expect(core.intentsOf("listBots")).toEqual([])
    const composer = composerFor(chat, s, { suggest: mentions.suggest })
    const titles = computed(() => composer.model.autocomplete.suggestions.get().map((row) => row.title))
    composer.model.composer.insertText("@")
    expect(titles.get()).toEqual([])
    await flushAll(s.h)
    expect(titles.get()).toEqual(["Ada Lovelace"])
    // The scripted core puts archived chats in both lists, the real one only in their own.
    expect(core.scripted.posted.flatMap((command) => (command.kind === "subscribe" && command.query.kind === "sidebar" ? [command.query.mode] : []))).toEqual(expect.arrayContaining(["all", "archived"]))
    core.publish([{ tx: core.intents.at(-1)!.tx, status: "confirmed", bots: [{ userId: uid(8), name: "Scout" }] }])
    await flushAll(s.h)
    expect(titles.get()).toEqual(["Ada Lovelace", "Scout"])
    composer.model.composer.insertText("gra")
    expect(titles.get()).toEqual(["Grace"])
    composer.model.composer.insertText(" @nob")
    expect(titles.get()).toEqual([])
    composer.dispose()
    mentions.dispose()

    // The next chat has them at once, and asks the server again.
    const next = people.suggestions({ access: signal({ userIds: new Set([me]), groupIds: new Set<string>() }), spaceId: signal(undefined) })
    const suggest: SuggestFn = next.suggest
    expect(suggest(at).map((row) => row.title)).toEqual(["Scout"])
    expect(core.intentsOf("listBots")).toHaveLength(2)
    next.dispose()
  })

  it("says so when a send mentions someone outside the private thread", async () => {
    const s = await setup()
    s.h.core.setParticipants(thread.id, [me, uid(2)], { complete: true })
    const chat = await s.open(thread.id)
    const notices: { title: string; description?: string }[] = []
    const mentions = new ChatMentions({
      chatId: chat.chatId,
      viewerId: me,
      client: s.session.client,
      chat: chat.model,
      notify: (notice) => void notices.push(notice),
      nameOf: (userId) => users.find((user) => user.id === userId)?.firstName,
    })
    mentions.suggest(at)
    await flushAll(s.h)
    const mention = (userId: string): Entity => ({ type: "mention", offset: 0, length: 4, userId: toUserId(userId) }) as Entity

    // Someone with access: nothing to say.
    expect(mentions.afterSend([mention("2")])).toEqual({ kind: "none" })
    expect(notices).toEqual([])
    // Someone outside, with no way to add them wired: the decision, and a notice.
    const decision = mentions.afterSend([mention("3")])
    expect(decision.kind === "prompt" || decision.kind === "autoAdd").toBe(true)
    expect(notices).toEqual([expect.objectContaining({ title: "Alan isn't in this thread" })])
    mentions.dispose()
  })

  const ruleFourteen = async (chat: ChatRow, mode: "confirm" | "hold" = "confirm") => {
    const s = await setup()
    s.h.core.setChat(chat)
    s.h.core.setParticipants(thread.id, [me, uid(2)], { complete: true })
    s.h.core.intentMode = mode
    const open = await s.open(thread.id)
    const notices: { title: string; description?: string; tone?: string; action?: { label: string; onAction: () => void } }[] = []
    const asked: ConfirmRequest[] = []
    const intents = (what: "addChatParticipants" | "removeChatParticipant") =>
      (what === "addChatParticipants" ? s.h.core.intentsOf("addChatParticipants") : s.h.core.intentsOf("removeChatParticipant")) as unknown[]
    const mentions = new ChatMentions({
      chatId: open.chatId,
      viewerId: me,
      client: s.session.client,
      chat: open.model,
      notify: (notice) => void notices.push(notice),
      nameOf: (userId) => users.find((user) => user.id === userId)?.firstName,
      addParticipants: ({ userIds, groupIds }) =>
        actionHandle(s.session.client.intent({ kind: "addChatParticipants", chatId: open.chatId, userIds: [...userIds], ...(groupIds.length > 0 ? { groupIds: [...groupIds] } : {}) }), "add them to this thread", {
          store: s.session.client.store,
          tracker: s.session.intents,
        }),
      removeParticipant: (who) =>
        actionHandle(s.session.client.intent({ kind: "removeChatParticipant", chatId: open.chatId, ...who }), "remove them from this thread", {
          store: s.session.client.store,
          tracker: s.session.intents,
        }),
      ask: (request) => void asked.push(request),
    })
    mentions.suggest(at)
    await flushAll(s.h)
    return { s, mentions, notices, asked, intents }
  }
  const mentionOf = (userId: string): Entity => ({ type: "mention", offset: 0, length: 4, userId: toUserId(userId) }) as Entity

  it("asks before adding someone a send mentioned outside the private thread, and adds them on confirm", async () => {
    const r = await ruleFourteen(thread)
    expect(r.mentions.afterSend([mentionOf("3")])).toEqual({ kind: "prompt", userIds: [uid(3)], groupIds: [] })
    expect(r.asked).toEqual([expect.objectContaining({ title: "Add Alan?", confirmLabel: "Add", destructive: false })])
    // Nothing is posted until the user answers.
    expect(r.intents("addChatParticipants")).toEqual([])
    r.asked[0]!.run()
    await flushAll(r.s.h)
    expect(r.intents("addChatParticipants")).toEqual([{ kind: "addChatParticipants", chatId: thread.id, userIds: [uid(3)] }])
    expect(r.notices).toEqual([expect.objectContaining({ title: "Added Alan" })])
    expect(r.notices[0]!.action).toBeUndefined()
    r.mentions.dispose()
  })

  it("adds at once with Undo when the sender may remove people, and asks nothing twice while the add is on its way", async () => {
    const r = await ruleFourteen({ ...thread, createdBy: me })
    expect(r.mentions.afterSend([mentionOf("3")])).toEqual({ kind: "autoAdd", userIds: [uid(3)], groupIds: [] })
    await flushAll(r.s.h)
    expect(r.asked).toEqual([])
    expect(r.intents("addChatParticipants")).toEqual([{ kind: "addChatParticipants", chatId: thread.id, userIds: [uid(3)] }])
    const added = r.notices.find((notice) => notice.title === "Added Alan")
    expect(added?.action?.label).toBe("Undo")
    added!.action!.onAction()
    await flushAll(r.s.h)
    expect(r.intents("removeChatParticipant")).toEqual([{ kind: "removeChatParticipant", chatId: thread.id, userId: uid(3) }])
    r.mentions.dispose()
  })

  it("auto-adds when the sender is an admin of the thread's space, not its creator (with the viewer's membership)", async () => {
    const space = "40" as SpaceID
    const r = await ruleFourteen({ ...thread, spaceId: space, createdBy: uid(2) })
    // Before the space's list arrives the viewer's role is unknown: the decision asks.
    expect(subOf(r.s.h, "spaceMembers")).toBeDefined()
    r.s.h.core.setSpaceMembers(space, [{ userId: me, role: "admin" }, { userId: uid(2) }, { userId: uid(3) }])
    await flushAll(r.s.h)
    expect(r.mentions.afterSend([mentionOf("3")])).toEqual({ kind: "autoAdd", userIds: [uid(3)], groupIds: [] })
    await flushAll(r.s.h)
    expect(r.asked).toEqual([])
    expect(r.intents("addChatParticipants")).toEqual([{ kind: "addChatParticipants", chatId: thread.id, userIds: [uid(3)] }])
    r.mentions.dispose()
    expect(subOf(r.s.h, "spaceMembers")).toBeUndefined()
  })

  it("asks when the sender is a plain member of the thread's space", async () => {
    const space = "40" as SpaceID
    const r = await ruleFourteen({ ...thread, spaceId: space, createdBy: uid(2) })
    r.s.h.core.setSpaceMembers(space, [{ userId: me, role: "member" }, { userId: uid(2) }, { userId: uid(3) }])
    await flushAll(r.s.h)
    expect(r.mentions.afterSend([mentionOf("3")])).toEqual({ kind: "prompt", userIds: [uid(3)], groupIds: [] })
    r.mentions.dispose()
  })

  it("leaves people an add is on its way for out of the next decision, and says so when the add is refused", async () => {
    const r = await ruleFourteen({ ...thread, createdBy: me }, "hold")
    r.mentions.afterSend([mentionOf("3")])
    expect(r.mentions.afterSend([mentionOf("3")])).toEqual({ kind: "none" })
    expect(r.intents("addChatParticipants")).toHaveLength(1)
    await flushAll(r.s.h)
    // Nobody is said to be added before the server took them.
    expect(r.notices).toEqual([])
    r.s.h.core.settleHeld("rejected", "server")
    await flushAll(r.s.h)
    expect(r.notices).toHaveLength(1)
    expect(r.notices.at(-1)).toMatchObject({ title: "Couldn't add them to this thread", tone: "error" })
    // Not added, so the next mention tries again.
    r.s.h.core.setParticipants(thread.id, [me, uid(2)], { complete: true })
    await flushAll(r.s.h)
    expect(r.mentions.afterSend([mentionOf("3")]).kind).toBe("autoAdd")
    r.mentions.dispose()
  })

  const work = "40" as SpaceID
  const designers: UserGroupRow = { kind: "userGroup", id: "500", spaceId: work, name: "Design", userIds: [uid(3)], memberCount: 1, currentUserIsMember: false }
  const theGroup = { type: "groupMention", offset: 0, length: 7, groupId: "500" } as Entity

  it("asks for a group as for a person, in one question for both", async () => {
    const r = await ruleFourteen({ ...thread, spaceId: work })
    r.s.h.core.setGroups([designers])
    await flushAll(r.s.h)
    expect(r.mentions.afterSend([theGroup])).toEqual({ kind: "prompt", userIds: [], groupIds: ["500"] })
    expect(r.asked.at(-1)).toMatchObject({ title: "Add Design?", description: "Design isn't in this thread and won't see your message unless added." })
    r.asked.at(-1)!.run()
    await flushAll(r.s.h)
    expect(r.intents("addChatParticipants")).toEqual([{ kind: "addChatParticipants", chatId: thread.id, userIds: [], groupIds: ["500"] }])
    expect(r.notices).toEqual([expect.objectContaining({ title: "Added Design" })])
    r.mentions.dispose()

    const again = await ruleFourteen({ ...thread, spaceId: work })
    again.s.h.core.setGroups([designers])
    await flushAll(again.s.h)
    again.mentions.afterSend([theGroup, mentionOf("3")])
    expect(again.asked).toEqual([
      expect.objectContaining({ title: "Add 2 mentions?", description: "Alan and Design aren't in this thread and won't see your message unless added." }),
    ])
    again.mentions.dispose()
  })

  it("adds a group at once with the people, and Undo takes both out and holds", async () => {
    const r = await ruleFourteen({ ...thread, spaceId: work, createdBy: me })
    r.s.h.core.setGroups([designers])
    await flushAll(r.s.h)
    r.mentions.afterSend([mentionOf("3"), theGroup])
    await flushAll(r.s.h)
    const added = r.notices.find((notice) => notice.title === "Added Alan and Design")
    added!.action!.onAction()
    await flushAll(r.s.h)
    expect(r.intents("removeChatParticipant")).toEqual([
      { kind: "removeChatParticipant", chatId: thread.id, userId: uid(3) },
      { kind: "removeChatParticipant", chatId: thread.id, groupId: "500" },
    ])
    expect(r.mentions.models.peek()!.participants.counts.peek()).toEqual({ people: 2, groups: 0 })
    expect(r.mentions.afterSend([mentionOf("3"), theGroup])).toEqual({ kind: "none" })
    r.mentions.dispose()
  })

  it("asks once: a Cancel holds while the chat stays open", async () => {
    const r = await ruleFourteen(thread)
    r.mentions.afterSend([mentionOf("3")])
    expect(r.mentions.afterSend([mentionOf("3")])).toEqual({ kind: "none" })
    expect(r.asked).toHaveLength(1)
    r.mentions.dispose()
  })

  it("says who was added and who was not when the server takes only some, and Undo is for those it took", async () => {
    const r = await ruleFourteen({ ...thread, spaceId: work, createdBy: me }, "hold")
    r.s.h.core.setGroups([designers])
    await flushAll(r.s.h)
    r.mentions.afterSend([mentionOf("3"), theGroup])
    await flushAll(r.s.h)
    // The server answers for each, so the core is asked for each.
    const [alan, design] = r.s.h.core.intents.filter(({ intent }) => intent.kind === "addChatParticipants")
    r.s.h.core.publish([{ tx: alan!.tx, status: "rejected", reason: "server" }, { tx: design!.tx, status: "confirmed" }])
    await flushAll(r.s.h)
    expect(r.notices).toEqual([
      expect.objectContaining({ title: "Couldn't add Alan", tone: "error" }),
      expect.objectContaining({ title: "Added Design" }),
    ])
    r.notices[1]!.action!.onAction()
    await flushAll(r.s.h)
    expect(r.intents("removeChatParticipant")).toEqual([{ kind: "removeChatParticipant", chatId: thread.id, groupId: "500" }])
    // Alan is not in, so the next mention tries again; the group's Undo holds.
    r.s.h.core.setParticipants(thread.id, [me, uid(2)], { complete: true })
    await flushAll(r.s.h)
    expect(r.mentions.afterSend([mentionOf("3"), theGroup])).toEqual({ kind: "autoAdd", userIds: [uid(3)], groupIds: [] })
    r.mentions.dispose()
  })

  it("says who was added, with Undo, also when the chat was left before the server answered", async () => {
    const r = await ruleFourteen({ ...thread, createdBy: me }, "hold")
    r.mentions.afterSend([mentionOf("3")])
    await flushAll(r.s.h)
    r.mentions.dispose()
    r.s.h.core.settleHeld("confirmed")
    await flushAll(r.s.h)
    expect(r.notices).toEqual([expect.objectContaining({ title: "Added Alan" })])
    r.notices[0]!.action!.onAction()
    await flushAll(r.s.h)
    expect(r.intents("removeChatParticipant")).toEqual([{ kind: "removeChatParticipant", chatId: thread.id, userId: uid(3) }])
  })

  /** The mentions of a chat whose text was a draft from before: nothing was typed, so nothing is known at the send. */
  const fromDraft = async (s: Awaited<ReturnType<typeof setup>>, id: ChatID) => {
    const chat = await s.open(id)
    const asked: ConfirmRequest[] = []
    const mentions = new ChatMentions({
      chatId: chat.chatId,
      viewerId: me,
      client: s.session.client,
      chat: chat.model,
      notify: () => {},
      nameOf: (userId) => users.find((user) => user.id === userId)?.firstName,
      addParticipants: () => { throw new Error("not asked yet") },
      ask: (request) => void asked.push(request),
    })
    return { mentions, asked }
  }

  it("asks once for all that were mentioned before who is in the thread was known", async () => {
    const s = await setup()
    s.h.core.setGroups([designers])
    s.h.core.setChat({ ...thread, spaceId: work })
    s.h.core.setParticipants(thread.id, [me, uid(2)], { complete: false, loading: true })
    const { mentions, asked } = await fromDraft(s, thread.id)
    mentions.afterSend([mentionOf("3")])
    mentions.afterSend([theGroup])
    await flushAll(s.h)
    expect(asked).toEqual([])
    s.h.core.setParticipants(thread.id, [me, uid(2)], { complete: true })
    await flushAll(s.h)
    // A second question would take the place of the first, which was then never answered.
    expect(asked.map(({ title }) => title)).toEqual(["Add 2 mentions?"])
    mentions.dispose()
  })

  it("calls somebody by the name in the message when the device does not have them yet", async () => {
    const s = await setup()
    s.h.core.setChat({ ...thread, spaceId: work })
    s.h.core.setParticipants(thread.id, [me, uid(2)], { complete: true })
    const { mentions, asked } = await fromDraft(s, thread.id)
    const text = "@Design and @Zoe: see here"
    mentions.afterSend([{ ...theGroup, offset: 0, length: 7 } as Entity, { ...mentionOf("9"), offset: 12, length: 4 } as Entity], undefined, text)
    await flushAll(s.h)
    expect(asked).toEqual([
      expect.objectContaining({ title: "Add 2 mentions?", description: "Zoe and Design aren't in this thread and won't see your message unless added." }),
    ])
    mentions.dispose()
  })

  it("does not ask for somebody a reply thread was opened to, before the thread's own people are known", async () => {
    const s = await setup()
    const reply: ChatRow = { ...thread, id: cid(301), parentChatId: thread.id, parentMessageId: toMessageId("7") }
    s.h.core.setChat(reply)
    s.h.core.setParticipants(thread.id, [me, uid(2)], { complete: true })
    s.h.core.setParticipants(reply.id, [], { complete: false, loading: true })
    const { mentions, asked } = await fromDraft(s, reply.id)
    mentions.afterSend([mentionOf("3")])
    await flushAll(s.h)
    expect(asked).toEqual([])
    s.h.core.setParticipants(reply.id, [uid(3)], { complete: true })
    await flushAll(s.h)
    expect(asked).toEqual([])
    // Known now: somebody who is in neither.
    expect(mentions.afterSend([mentionOf("9")])).toMatchObject({ kind: "prompt", userIds: [uid(9)] })
    mentions.dispose()
  })

  it("waits for who is in the thread when a mention was sent before that was known", async () => {
    const r = await ruleFourteen(thread)
    r.mentions.dispose()
    const asked: ConfirmRequest[] = []
    // Nothing typed here: the text was a draft from before.
    r.s.h.core.setParticipants(thread.id, [me, uid(2)], { complete: false, loading: true })
    const chat = await r.s.open(thread.id)
    const mentions = new ChatMentions({
      chatId: chat.chatId,
      viewerId: me,
      client: r.s.session.client,
      chat: chat.model,
      notify: () => {},
      nameOf: () => "Alan",
      addParticipants: () => { throw new Error("not asked yet") },
      ask: (request) => void asked.push(request),
    })
    mentions.afterSend([mentionOf("2"), mentionOf("3")])
    await flushAll(r.s.h)
    expect(asked).toEqual([])
    r.s.h.core.setParticipants(thread.id, [me, uid(2)], { complete: true })
    await flushAll(r.s.h)
    expect(asked).toEqual([expect.objectContaining({ title: "Add Alan?" })])
    mentions.dispose()
  })
})

describe("emoji in the pane", () => {
  it("lists emoji for `:` and people for `@` in one composer", async () => {
    const s = await setup()
    s.h.core.setParticipants(thread.id, [me, uid(2), uid(3)], { complete: true })
    const chat = await s.open(thread.id)
    const mentions = new ChatMentions({ chatId: chat.chatId, viewerId: me, client: s.session.client, chat: chat.model, notify: () => {} })
    const composer = createChatComposer({
      chat,
      paneId: s.paneId,
      safeUrl: (url) => url,
      shell: s.shell,
      unsaved: new UnsavedWork(),
      focusTimeline: () => {},
      suggest: (trigger) => (trigger.kind === "emoji" ? s.shell.emoji.suggest(trigger) : mentions.suggest(trigger)),
    })
    const titles = computed(() => composer.model.autocomplete.suggestions.get().map((row) => row.title))

    composer.model.composer.insertText(":thumbsup")
    expect(titles.get()).toEqual([])
    // The table comes through a dynamic import, which a cold machine takes its time over.
    await vi.waitFor(() => expect(titles.get()[0]).toBe(":thumbsup:"), { timeout: 5_000 })

    composer.model.composer.insertText(" @")
    await flushAll(s.h)
    expect(titles.get()).toEqual(expect.arrayContaining(["Ada Lovelace", "Alan Turing"]))
    composer.dispose()
    mentions.dispose()
  })
})

describe("what the shell hands the sidebar and the rows", () => {
  it("gives each sidebar row its chat's compose activity from one subscription (`typingFor`)", async () => {
    const s = await setup()
    const row = s.shell.typingFor({ chatId: thread.id } as Parameters<typeof s.shell.typingFor>[0])
    const other = s.shell.typingFor({ chatId: direct.id } as Parameters<typeof s.shell.typingFor>[0])
    expect(row?.peek()).toMatchObject({ typing: false })
    s.h.core.setCompose([{ chatId: thread.id, userId: uid(2), action: "typing" }])
    await flushAll(s.h)
    expect(row?.peek()).toMatchObject({ typing: true, status: { kind: "typing", text: `${N("Ada Lovelace")} is typing` } })
    expect(other?.peek()).toMatchObject({ typing: false })
    expect(s.h.core.scripted.posted.filter((command) => command.kind === "subscribe" && command.query.kind === "composeActions")).toHaveLength(1)
    s.shell.dispose()
    expect(subOf(s.h, "composeActions")).toBeUndefined()
  })
})

describe("typing", () => {
  const compose = (chatId: ChatID, userId: string, action: ComposeActivity["action"] = "typing"): ComposeActivity => ({
    chatId,
    userId: toUserId(userId),
    action,
  })

  const coreSub = (s: Awaited<ReturnType<typeof setup>>) => subOf(s.h, "core")

  it("puts typing in the header subtitle after the connection state and before the DM details", async () => {
    const s = await setup()
    const chat = await s.open(thread.id)
    expect(chat.subtitle.peek()).toEqual({ kind: "none" })

    s.h.core.setCompose([compose(thread.id, "2")])
    await flushAll(s.h)
    expect(chat.subtitle.peek()).toEqual({ kind: "typing", text: `${N("Ada Lovelace")} is typing` })
    expect(chat.activity.peek()?.kind).toBe("typing")

    // Other activity takes the same place.
    s.h.core.setCompose([compose(thread.id, "3", "uploadingPhoto")])
    await flushAll(s.h)
    expect(chat.subtitle.peek()).toEqual({ kind: "typing", text: `${N("Alan")} is sending photo` })
    expect(chat.activity.peek()?.kind).toBe("sending")

    // The connection state wins over typing.
    s.h.core.scripted.patch({
      resources: [
        {
          sub: coreSub(s)!,
          value: { kind: "core", phase: "ready", connection: "waitingForNetwork", storage: "persistent", buildId: "b" },
        },
      ],
    })
    await flushAll(s.h)
    s.h.time.advance(2_000)
    await flushAll(s.h)
    expect(chat.subtitle.peek().kind).toBe("connection")
  })

  it(`${N("shows a bot direct message's details only while nobody")} is typing`, async () => {
    const s = await setup()
    const chat = await s.open(botChat.id)
    expect(chat.subtitle.peek()).toEqual({ kind: "bot" })
    s.h.core.setCompose([compose(botChat.id, "7")])
    await flushAll(s.h)
    expect(chat.subtitle.peek()).toEqual({ kind: "typing", text: "typing" })
    s.h.core.setCompose([])
    await flushAll(s.h)
    expect(chat.subtitle.peek()).toEqual({ kind: "bot" })
  })

  it("reports this user's typing from the composer's input, and stops it on send and when the composer empties", async () => {
    const s = await setup()
    const chat = await s.open(direct.id)
    const reporter = createComposeReporter({ chatId: direct.id, clock: s.h.time, client: s.session.client })
    const composer = createChatComposer({
      chat,
      paneId: s.paneId,
      safeUrl: (url) => url,
      shell: s.shell,
      unsaved: new UnsavedWork(),
      focusTimeline: () => {},
      reporter,
    })
    const actions = () => s.h.core.intentsOf("composeAction").map((intent) => intent.action)
    await flushAll(s.h)
    expect(actions()).toEqual([])

    composer.model.composer.insertText("h")
    await flushAll(s.h)
    expect(actions()).toEqual(["typing"])
    // Within 3 s, more input sends nothing more.
    composer.model.composer.insertText("i")
    await flushAll(s.h)
    expect(actions()).toEqual(["typing"])

    // Send: the stop goes out with the message.
    composer.model.send()
    // What reads the Markdown of a message comes with the first send, so this one takes a moment.
    await vi.waitFor(async () => {
      await flushAll(s.h)
      expect(s.h.core.intentsOf("sendText")).toHaveLength(1)
    })
    expect(actions()).toEqual(["typing", null])

    // Typing again reports at once; emptying the composer stops it.
    composer.model.composer.insertText("x")
    await flushAll(s.h)
    expect(actions()).toEqual(["typing", null, "typing"])
    composer.model.composer.setDraft({ text: "", revision: composer.model.composer.doc.peek().revision + 1 })
    await flushAll(s.h)
    expect(actions()).toEqual(["typing", null, "typing", null])

    // Disposing the composer disposes its reporter.
    composer.dispose()
    expect(reporter.current()).toBeNull()
  })
})
