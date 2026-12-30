import type { DraftRow, MessageRow, MessageRowId, QueryDescriptor, WindowResource } from "@inline/core-protocol"
import type { ChatID, MessageID, UserID } from "@inline/ids"
import { manualTime, signal } from "@inline/reactive"
import { createFakeHost } from "@inline/timeline/testing"
import { AccountSession } from "@inline/view/features"
import { describe, expect, it, vi } from "vitest"
import { coreHarness, microtasks } from "../../app/test-fixtures"
import { ChatPaneModel, followDraft, paneDestination, type ChatPaneOptions } from "./chat-pane-model"

const cid = (n: number) => String(n) as ChatID
const mid = (n: number) => String(n) as MessageID
const me = "7" as UserID

const message = (chat: number, n: number, text = `m${n}`): MessageRow => ({
  kind: "message",
  id: `${chat}:${n}` as MessageRowId,
  chatId: cid(chat),
  messageId: mid(n),
  fromId: "9" as UserID,
  out: false,
  date: 1_800_000_000 + n,
  text,
  state: "sent",
} as MessageRow)

const windowResource = (extra: Partial<WindowResource> = {}): WindowResource => ({
  kind: "window",
  hasOlder: false,
  hasNewer: false,
  atLatest: true,
  loading: "none",
  ...extra,
})

const setup = (extra: Partial<ChatPaneOptions> = {}) => {
  const time = manualTime()
  const core = coreHarness(time)
  const session = new AccountSession({ userId: me, token: "t", connect: () => core.connection, clock: time })
  const paneId = session.workspace.focusedPaneId.peek()
  const events: string[] = []
  const moved: [ChatID, ChatID][] = []
  const options: ChatPaneOptions = {
    session,
    timeZone: "UTC",
    clock: { now: () => time.now(), setTimeout: () => () => {} },
    frames: { request: () => () => {} },
    hooks: {
      onSwitch: () => events.push("switch"),
      onRowsShown: () => events.push("rows"),
      onReplaced: (from, to) => void moved.push([from, to]),
    },
    ...extra,
  }
  const pane = new ChatPaneModel(options)
  pane.follow(paneDestination(session.workspace, paneId))
  const isWindow = (chat: number) => (query: QueryDescriptor) => query.kind === "chatWindow" && query.chatId === cid(chat)
  const flush = async () => {
    time.frame()
    await microtasks()
  }
  /** The core answers a chat's window with these messages. */
  const answer = async (chat: number, rows: MessageRow[], extra: Partial<WindowResource> = {}) => {
    core.list(isWindow(chat), rows)
    core.endpoint.patch({ resources: [{ sub: core.sub(isWindow(chat)), value: windowResource(extra) }] })
    await flush()
  }
  const open = (chat: number) => session.workspace.open({ kind: "chat", chatId: cid(chat) })
  return { time, core, session, options, pane, events, moved, answer, open, flush, isWindow }
}

describe("ChatPaneModel", () => {
  it("follows the pane's destination and feeds the timeline once the core answers", async () => {
    const s = setup()
    expect(s.pane.current.peek()).toBeUndefined()
    s.open(5)
    const chat = s.pane.current.peek()!
    expect(chat.chatId).toBe(cid(5))
    expect(chat.opened.peek()).toBe(false)
    expect(chat.timeline.items.peek()).toEqual([])
    await s.answer(5, [message(5, 1), message(5, 2)])
    expect(chat.opened.peek()).toBe(true)
    expect(chat.timeline.items.peek().filter((item) => item.kind === "message")).toHaveLength(2)
    expect(s.events).toEqual(["rows"])
  })

  it("swaps models in the same pane, and a resident chat repaints from memory in the same task", async () => {
    const s = setup()
    s.open(5)
    await s.answer(5, [message(5, 1)])
    const first = s.pane.current.peek()!
    s.open(6)
    const second = s.pane.current.peek()!
    expect(second.chatId).toBe(cid(6))
    expect(first.disposed).toBe(true)
    // Chat 5 stays resident: its window subscription is still open.
    expect(s.core.openSubs().some(s.isWindow(5))).toBe(true)
    await s.answer(6, [message(6, 1)])

    s.events.length = 0
    s.open(5)
    const back = s.pane.current.peek()!
    expect(back).not.toBe(first)
    expect(back.model).toBe(first.model)
    // Opened with its rows before any frame or patch: the next paint shows them.
    expect(back.opened.peek()).toBe(true)
    expect(back.timeline.items.peek().filter((item) => item.kind === "message")).toHaveLength(1)
    expect(s.events).toEqual(["switch", "rows"])
    // `__inlineApp.openChat.source`: the first visit came from the core, the second from memory.
    expect(first.source.peek()).toBe("sqlite")
    expect(back.source.peek()).toBe("memory")
  })

  it("jumps within the same chat for a message destination instead of reopening it", async () => {
    const s = setup()
    s.open(5)
    await s.answer(5, [message(5, 1), message(5, 2)])
    const chat = s.pane.current.peek()!
    s.session.workspace.open({ kind: "message", chatId: cid(5), messageId: mid(1) })
    expect(s.pane.current.peek()).toBe(chat)
    expect(chat.target.messageId).toBe(mid(1))
  })

  it("jumps again when the message it shows is opened again, and on nothing else", async () => {
    const s = setup()
    const { workspace } = s.session
    const paneId = workspace.focusedPaneId.peek()
    s.pane.jumpOnReopen(workspace, paneId)
    const link = { kind: "message", chatId: cid(5), messageId: mid(1) } as const
    workspace.open(link)
    const jump = vi.spyOn(s.pane.current.peek()!.timeline, "jumpToMessage")
    // Still loading: the chat opens at the message by itself.
    workspace.open(link)
    expect(jump).not.toHaveBeenCalled()
    await s.answer(5, [message(5, 1), message(5, 2)])
    jump.mockClear()

    workspace.open(link)
    expect(jump.mock.calls).toEqual([[mid(1), { highlight: true }]])

    // Another pane opened, reopened, focused and closed; new rows; the chat itself opened.
    workspace.open(link, { intent: "newPane" })
    workspace.open(link)
    workspace.focus(paneId)
    workspace.closePane(workspace.panes.peek()[1]!.id)
    await s.answer(5, [message(5, 1), message(5, 2), message(5, 3)])
    s.open(5)
    s.open(5)
    expect(jump).toHaveBeenCalledTimes(1)

    s.pane.dispose()
    workspace.open(link)
    workspace.open(link)
    expect(jump).toHaveBeenCalledTimes(1)
  })

  describe("a reply thread that opened before the server had made it", () => {
    const start = async () => {
      const s = setup()
      const { workspace } = s.session
      const paneId = workspace.focusedPaneId.peek()
      const back = vi.fn(() => void workspace.back(paneId))
      s.pane.followReplaced(workspace, paneId, back)
      s.open(5)
      await s.answer(5, [message(5, 1)])
      const thread = (id: number) => ({ kind: "thread", parentChatId: cid(5), threadId: cid(id) }) as const
      const replaced = (id: number, by: number) => s.answer(id, [], { replacedBy: cid(by) })
      const shown = () => ({ on: workspace.destination(paneId), behind: workspace.backEntries(paneId).map((entry) => entry.destination).filter(({ kind }) => kind !== "empty") })
      return { ...s, workspace, paneId, back, thread, replaced, shown }
    }
    const parent = { kind: "chat", chatId: cid(5) } as const

    it("goes on to the thread that somebody else started first, in the same place of the history", async () => {
      const s = await start()
      s.workspace.open(s.thread(90))
      await s.replaced(90, 91)
      expect(s.shown()).toEqual({ on: s.thread(91), behind: [parent] })
      expect(s.pane.current.peek()?.chatId).toBe(cid(91))
      expect(s.moved).toEqual([[cid(90), cid(91)]])

      // Opened from the sidebar, or by a link to a message in it.
      s.open(92)
      await s.replaced(92, 93)
      expect(s.shown().on).toEqual({ kind: "chat", chatId: cid(93) })
      s.workspace.open({ kind: "message", chatId: cid(94), messageId: mid(1) })
      await s.replaced(94, 95)
      expect(s.shown().on).toEqual({ kind: "chat", chatId: cid(95) })
      expect(s.back).not.toHaveBeenCalled()
    })

    it("goes back to the chat when the server would not make it", async () => {
      const s = await start()
      s.workspace.open(s.thread(90))
      await s.replaced(90, 5)
      expect(s.shown()).toEqual({ on: parent, behind: [] })
      expect(s.back).toHaveBeenCalledTimes(1)
      expect(s.moved).toEqual([[cid(90), cid(5)]])

      // Forward to it: back again.
      s.workspace.forward(s.paneId)
      await s.flush()
      expect(s.shown()).toEqual({ on: parent, behind: [] })
    })

    it("shows the chat in its place when that is not where the pane came from", async () => {
      const s = await start()
      s.open(6)
      s.workspace.open(s.thread(90))
      await s.replaced(90, 5)
      expect(s.shown()).toEqual({ on: parent, behind: [{ kind: "chat", chatId: cid(6) }, parent] })
      expect(s.back).not.toHaveBeenCalled()
    })

    it("leaves a pane alone that shows something else by then, until it comes back", async () => {
      const s = await start()
      s.workspace.open(s.thread(90))
      s.open(6)
      await s.replaced(90, 91)
      expect(s.shown().on).toEqual({ kind: "chat", chatId: cid(6) })
      s.workspace.back(s.paneId)
      await s.flush()
      expect(s.shown()).toEqual({ on: s.thread(91), behind: [parent] })
    })

    it("closes the pane that was opened for it, beside the chat", async () => {
      const s = await start()
      const beside = async (id: number, by: number) => {
        s.workspace.open(s.thread(id), { intent: "otherPane" })
        const paneId = s.workspace.focusedPaneId.peek()
        const pane = new ChatPaneModel(s.options)
        pane.follow(paneDestination(s.workspace, paneId))
        pane.followReplaced(s.workspace, paneId, s.back)
        await s.replaced(id, by)
        return s.workspace.panes.peek().map(({ id }) => s.workspace.destination(id))
      }
      expect(await beside(90, 5)).toEqual([parent])
      expect(s.workspace.focusedPaneId.peek()).toBe(s.paneId)
      // The thread somebody else started stays beside it.
      expect(await beside(91, 92)).toEqual([parent, s.thread(92)])
    })

    it("goes nowhere once the pane is closed", async () => {
      const s = await start()
      s.workspace.open(s.thread(90))
      s.pane.dispose()
      await s.replaced(90, 91)
      expect(s.shown().on).toEqual(s.thread(90))
    })
  })

  it("goes to a linked message once for each time it is opened, not each time the pane is built again", async () => {
    const s = setup()
    const { workspace } = s.session
    const paneId = workspace.focusedPaneId.peek()
    const build = () => {
      const fake = createFakeHost({ viewportHeight: 200 })
      const pane = new ChatPaneModel({ ...s.options, clock: fake.clock, frames: fake.frames, entry: () => workspace.currentEntry(paneId) })
      pane.follow(paneDestination(workspace, paneId))
      const chat = pane.current.peek()!
      /** Render what the timeline wants, so it can go where it is told. */
      const show = () => {
        for (let turn = 0; turn < 3; turn += 1) {
          fake.setRows(chat.timeline.rendered.peek().map(({ key }) => ({ key, height: 40 })))
          fake.advance(1_000)
        }
      }
      return {
        pane,
        chat,
        show: () => {
          chat.timeline.attach(fake.host)
          show()
        },
        toLatest: () => {
          chat.timeline.jumpToLatest()
          show()
        },
      }
    }
    s.pane.dispose()
    const link = { kind: "message", chatId: cid(5), messageId: mid(3) } as const
    workspace.open(link)
    const rows = Array.from({ length: 40 }, (_, index) => message(5, index + 1))
    let view = build()
    await s.answer(5, rows)
    expect(view.chat.timeline.mode.peek()).toBe("target")

    // Built again before it got there: it still has to go.
    view.pane.dispose()
    view = build()
    expect(view.chat.timeline.mode.peek()).toBe("target")
    view.show()
    expect(view.chat.timeline.highlight.peek()?.key).toContain("5:3")

    // There, and the reader has gone on to the newest: that is where the next one opens.
    view.toLatest()
    view.pane.dispose()
    view = build()
    expect(view.chat.timeline.mode.peek()).not.toBe("target")
    expect(view.chat.timeline.highlight.peek()).toBeNull()

    // The same link opened from elsewhere is another navigation.
    view.pane.dispose()
    workspace.open({ kind: "chat", chatId: cid(6) })
    workspace.open(link)
    view = build()
    expect(view.chat.timeline.mode.peek()).toBe("target")
    view.pane.dispose()
  })

  it("opens a message link around that message", () => {
    const s = setup()
    s.session.workspace.open({ kind: "message", chatId: cid(5), messageId: mid(40) })
    const window = s.core.openSubs().find(s.isWindow(5))
    expect(window).toMatchObject({ kind: "chatWindow", anchor: { around: mid(40) } })
  })

  it("clears the pane for a destination without a chat and releases everything on dispose", async () => {
    const s = setup()
    s.open(5)
    const chat = s.pane.current.peek()!
    s.session.workspace.open({ kind: "settings" })
    expect(s.pane.current.peek()).toBeUndefined()
    expect(chat.disposed).toBe(true)
    s.pane.dispose()
    s.open(6)
    expect(s.pane.current.peek()).toBeUndefined()
  })

  it("restores the draft synchronously for a resident chat, and follows every change of the stored one", async () => {
    const s = setup()
    s.open(5)
    const chat = s.pane.current.peek()!
    expect(chat.initialDraft()).toBeUndefined()
    const followed: unknown[] = []
    const stop = followDraft(chat, { followStored: (draft) => followed.push(draft) })
    // Not known yet, which is not the same as no draft.
    expect(followed).toEqual([])
    const draftSub = s.core.sub((query) => query.kind === "draft")
    s.core.endpoint.patch({ lists: [{ sub: draftSub, op: "replace", keys: [] }] })
    await s.flush()
    expect(followed).toEqual([null])
    const draft: DraftRow = { kind: "draft", id: cid(5), text: "hello", revision: 3 }
    s.core.endpoint.patch({ rows: [{ op: "upsert", row: draft }] })
    await s.flush()
    expect(chat.initialDraft()).toEqual({ text: "hello", revision: 3 })
    s.core.endpoint.patch({ rows: [{ op: "remove", kind: "draft", id: cid(5) }] })
    await s.flush()
    expect(followed).toEqual([null, { text: "hello", revision: 3 }, null])
    stop()
  })

  describe("what the timeline no longer draws", () => {
    /** The chat on screen. */
    const onScreen = () => {
      const fake = createFakeHost({ viewportHeight: 600, devicePixelRatio: 1 })
      const s = setup({ clock: fake.clock, frames: fake.frames })
      s.open(5)
      const chat = s.pane.current.peek()!
      chat.timeline.attach(fake.host)
      const draw = () => {
        for (let frame = 0; frame < 30; frame += 1) {
          fake.setRows(chat.timeline.rendered.peek().map((item) => ({ key: item.key, height: 60 })))
          fake.frame()
        }
      }
      return {
        ...s,
        chat,
        /** The core answers, and the page draws what the timeline asks for. */
        show: async (rows: MessageRow[], extra: Partial<WindowResource> = {}) => {
          await s.answer(5, rows, extra)
          draw()
        },
        released: () => s.core.endpoint.commands("trimWindow").map((command) => command.keep),
      }
    }

    const messages = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) => message(5, from + index))

    it("is not what only just came: older messages, above which the day's line moves", async () => {
      const s = onScreen()
      await s.show(messages(2, 2), { hasOlder: true })
      await s.show(messages(1, 2))
      expect(s.chat.model.rowKeys.peek()).toHaveLength(2)

      // A page, for a reader at the end of a full view.
      await s.show(messages(101, 150), { hasOlder: true })
      await s.show(messages(51, 150), { hasOlder: true })
      expect(s.chat.model.rowKeys.peek()).toHaveLength(100)
      expect(s.released()).toEqual([])
    })

    it("is not what went and came back", async () => {
      const s = onScreen()
      await s.show(messages(1, 3))
      await s.show([])
      await s.show(messages(4, 4), { hasOlder: true })
      await s.show(messages(1, 4))
      await s.show(messages(1, 3))
      expect(s.chat.model.rowKeys.peek()).toHaveLength(3)
      expect(s.released()).toEqual([])
    })

    it("is not what a jump leaves behind", async () => {
      const s = onScreen()
      await s.show(messages(1, 250))
      await s.show(messages(1, 400))
      const drawn = s.chat.timeline.rendered.peek().length
      s.chat.timeline.jumpToMessage(mid(20))
      await s.show(messages(1, 400))
      expect(s.chat.timeline.rendered.peek().length).toBeLessThan(drawn)
      expect(s.chat.model.rowKeys.peek()).toHaveLength(400)
      expect(s.released()).toEqual([])
    })

    it("goes from the core's memory once there is much of it, and an album stays whole", async () => {
      const s = onScreen()
      const photo = (row: MessageRow): MessageRow => ({ ...row, groupedId: "8", media: { kind: "photo", id: `p${row.messageId}`, width: 10, height: 10 } } as unknown as MessageRow)
      await s.show(messages(1, 5))
      await s.show([...messages(1, 397), ...messages(398, 400).map(photo)])
      expect(s.chat.timeline.items.peek().at(-1)).toMatchObject({ album: [{ messageId: "398" }, { messageId: "399" }, { messageId: "400" }] })
      expect(s.released()).toEqual([{ from: mid(199) }])
      expect(s.chat.model.rowKeys.peek()).toHaveLength(202)
    })
  })

  it("tells the timeline that the first page was refused, and again when it is not", async () => {
    const s = setup()
    s.open(5)
    const chat = s.pane.current.peek()!
    await s.answer(5, [], { hasOlder: true })
    expect(chat.timelineWindow.peek().failed).toBeUndefined()
    await s.answer(5, [], { hasOlder: true, failed: true })
    expect(chat.timelineWindow.peek().failed).toBe(true)
    await s.answer(5, [], { hasOlder: true })
    expect(chat.timelineWindow.peek().failed).toBeUndefined()
  })

  it("tells the timeline the connection is gone, also while the header leaves that to the sidebar", async () => {
    const s = setup({ connection: signal(undefined) })
    s.open(5)
    const chat = s.pane.current.peek()!
    const lost = vi.spyOn(chat.timeline, "connectionLost")
    s.core.core({ connection: "waitingForNetwork" })
    await s.flush()
    // With the chats on the device it is said once it has lasted a second.
    s.time.advance(1_000)
    await s.flush()
    expect(lost).toHaveBeenCalledOnce()
    expect(chat.subtitle.peek()).toEqual({ kind: "none" })
  })

  it("keeps the reader following what they send", async () => {
    const s = setup()
    s.open(5)
    await s.answer(5, [message(5, 1)])
    const chat = s.pane.current.peek()!
    void chat.send({ kind: "send", text: "hi", entities: [], revision: 1 })
    expect(s.core.endpoint.commands("intent").at(-1)).toMatchObject({ intent: { kind: "sendText", text: "hi" } })
    // The optimistic row is in the window in the same task.
    expect(chat.model.rowKeys.peek()).toHaveLength(2)
  })

  it("shows the connection state in the subtitle", async () => {
    const s = setup()
    s.open(5)
    const chat = s.pane.current.peek()!
    expect(chat.subtitle.peek()).toEqual({ kind: "none" })
    s.core.core({ connection: "connecting" })
    await s.flush()
    // With the chats on the device it is said once it has lasted a second.
    s.time.advance(1_000)
    await s.flush()
    expect(chat.subtitle.peek()).toEqual({ kind: "connection", state: "connecting" })
  })
})
