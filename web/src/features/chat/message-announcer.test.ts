// @vitest-environment happy-dom
import { rowKey, type MessageRow, type MessageRowId, type RowKey } from "@inline/core-protocol"
import type { ChatID, MessageID, UserID } from "@inline/ids"
import { signal, type Signal } from "@inline/reactive"
import { afterEach, describe, expect, it } from "vitest"
import { ANNOUNCE_AT_ONCE, announceMessages, BOT_QUIET_MS, type AnnouncedWindow } from "./message-announcer"

/** Timers fired by `advance`. */
const manualClock = () => {
  let now = 0
  let timers: { at: number; fn: () => void }[] = []
  return {
    setTimeout: (fn: () => void, ms: number) => {
      const timer = { at: now + ms, fn }
      timers.push(timer)
      return () => void (timers = timers.filter((other) => other !== timer))
    },
    advance: (ms: number) => {
      now += ms
      const due = timers.filter((timer) => timer.at <= now)
      timers = timers.filter((timer) => timer.at > now)
      for (const timer of due) timer.fn()
    },
  }
}

let chatNumber = 0
let detach: (() => void) | undefined
afterEach(() => {
  detach?.()
  document.body.innerHTML = ""
})

const setup = (ids: readonly number[] = [1, 2, 3], options: { ready?: boolean } = {}) => {
  // A chat of its own per test: a message is said once per page.
  const chatId = String(++chatNumber) as ChatID
  const rows = new Map<RowKey, Signal<MessageRow | undefined>>()
  const rowKeys = signal<readonly RowKey[]>([])
  const window = signal<AnnouncedWindow>({ ready: options.ready ?? true, atLatest: true, loading: "none" })
  const clock = manualClock()
  const put = (id: number, more: Partial<MessageRow> = {}) => {
    const rowId = `${chatId}:${more.messageId === undefined && "messageId" in more ? `r${id}` : id}` as MessageRowId
    const key = rowKey("message", rowId)
    const row: MessageRow = {
      kind: "message",
      id: rowId,
      chatId,
      messageId: String(id) as MessageID,
      fromId: "2" as UserID,
      out: false,
      date: 1_800_000_000 + id,
      text: `m${id}`,
      state: "sent",
      ...more,
    }
    const existing = rows.get(key)
    if (existing) existing.set(row)
    else rows.set(key, signal<MessageRow | undefined>(row))
    return key
  }
  const row = (key: RowKey) => rows.get(key) ?? signal<MessageRow | undefined>(undefined)
  const arrive = (...entries: readonly (number | [number, Partial<MessageRow>])[]) =>
    rowKeys.set([...rowKeys.peek(), ...entries.map((entry) => (typeof entry === "number" ? put(entry) : put(...entry)))])
  const people: Record<string, { name: string; bot: boolean }> = { "2": { name: "Ada", bot: false }, "7": { name: "Claude", bot: true } }
  const attach = (area = document.body.appendChild(document.createElement("div"))) => {
    const stop = announceMessages(area, { chat: { rowKeys, window, row }, person: (userId) => people[userId], clock })
    return { area, stop, lines: () => [...area.querySelectorAll("[role=log] p")].map((line) => line.textContent) }
  }
  arrive(...ids)
  const log = attach()
  detach = log.stop
  return { ...log, attach, arrive, put, row, rowKeys, window, clock }
}

describe("incoming messages, said", () => {
  it("says a message that arrives, not what the chat opened with", () => {
    const t = setup()
    expect(t.lines()).toEqual([])
    t.arrive(4)
    expect(t.lines()).toEqual(["Ada: m4"])
  })

  it("counts from the first page when the chat opens empty", () => {
    const t = setup([], { ready: false })
    t.arrive(1, 2)
    expect(t.lines()).toEqual([])
    t.window.set({ ready: true, atLatest: true, loading: "none" })
    expect(t.lines()).toEqual([])
    t.arrive(3)
    expect(t.lines()).toEqual(["Ada: m3"])
  })

  it.each<[what: string, window: Partial<AnnouncedWindow>]>([
    ["on its way", { loading: "initial" }],
    ["refused", { failed: true }],
    ["not for this account", { noAccess: true }],
  ])("does not say the first page when it comes late: %s before", (_what, state) => {
    const t = setup([], { ready: false })
    t.window.set({ ready: true, atLatest: true, loading: "none", ...state })
    t.arrive(...Array.from({ length: 50 }, (_none, index) => index + 1))
    t.window.set({ ready: true, atLatest: true, loading: "none" })
    expect(t.lines()).toEqual([])
    t.arrive(51)
    expect(t.lines()).toEqual(["Ada: m51"])
  })

  it("says the first message of an empty chat", () => {
    const t = setup([])
    t.arrive(1)
    expect(t.lines()).toEqual(["Ada: m1"])
  })

  it("does not say the viewer's own messages or older pages", () => {
    const t = setup([10, 11])
    t.arrive([12, { out: true }], [13, { out: true, messageId: undefined as never, state: "sending" }])
    t.rowKeys.set([t.put(8), t.put(9), ...t.rowKeys.peek()])
    expect(t.lines()).toEqual([])
    t.arrive(14)
    expect(t.lines()).toEqual(["Ada: m14"])
  })

  it("waits for a bot's text to be still, then says it once", () => {
    const t = setup()
    t.arrive([4, { fromId: "7" as UserID, text: "Look" }])
    t.clock.advance(BOT_QUIET_MS - 1)
    t.put(4, { fromId: "7" as UserID, text: "Looking at it" })
    t.clock.advance(BOT_QUIET_MS - 1)
    expect(t.lines()).toEqual([])
    t.clock.advance(1)
    expect(t.lines()).toEqual(["Claude: Looking at it"])
    t.put(4, { fromId: "7" as UserID, text: "Looking at it. Done" })
    t.clock.advance(BOT_QUIET_MS)
    expect(t.lines()).toEqual(["Claude: Looking at it"])
  })

  it("does not say a bot's message that was deleted meanwhile", () => {
    const t = setup()
    t.arrive([4, { fromId: "7" as UserID }])
    ;(t.row(t.rowKeys.peek().at(-1)!) as Signal<MessageRow | undefined>).set(undefined)
    t.clock.advance(BOT_QUIET_MS)
    expect(t.lines()).toEqual([])
  })

  it("drops the line of a message that is deleted later", () => {
    const t = setup()
    t.arrive(4, 5)
    t.rowKeys.set(t.rowKeys.peek().filter((_, index) => index !== 3))
    expect(t.lines()).toEqual(["Ada: m5"])
    t.arrive(6)
    expect(t.lines()).toEqual(["Ada: m5", "Ada: m6"])
  })

  it("counts many that come at once, and says them in order when they are few", () => {
    const t = setup()
    t.arrive(4, 5)
    expect(t.lines()).toEqual(["Ada: m4", "Ada: m5"])
    t.arrive(...Array.from({ length: ANNOUNCE_AT_ONCE + 1 }, (_, index) => 6 + index))
    expect(t.lines().at(-1)).toBe(`${ANNOUNCE_AT_ONCE + 1} new messages`)
  })

  it("says what came while history was on screen when the newest messages show again", () => {
    const t = setup()
    t.window.set({ ready: true, atLatest: false, loading: "none" })
    t.arrive(4)
    expect(t.lines()).toEqual([])
    t.window.set({ ready: true, atLatest: true, loading: "none" })
    expect(t.lines()).toEqual(["Ada: m4"])
  })

  it("says a message once when two panes show the chat", () => {
    const t = setup()
    const other = t.attach()
    t.arrive(4)
    expect([...t.lines(), ...other.lines()]).toEqual(["Ada: m4"])
    other.stop()
    expect(other.area.childElementCount).toBe(0)
  })
})
