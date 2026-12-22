// @vitest-environment happy-dom
import type { ConnectionState, DialogRow, Intent, IntentResult, ResourceValue } from "@inline/core-protocol"
import type { ChatID, MessageID } from "@inline/ids"
import { effect, signal } from "@inline/reactive"
import { afterEach, describe, expect, it, vi } from "vitest"
import { ChatActivity } from "./chat-activity"

const chatId = "71" as ChatID
const mid = (n: number) => String(n) as MessageID

const dialog = (mentions: number, reactions = 0): DialogRow =>
  ({ kind: "dialog", id: "d", chatId, unreadCount: 0, unreadMark: false, pinned: false, archived: false, open: true, unreadMentionsCount: mentions, unreadReactionsCount: reactions }) as DialogRow

const setup = (listed: { mention: number[]; reaction: number[] }, connection: ConnectionState = "connected", initial: DialogRow | undefined = dialog(2, 1)) => {
  const sent: Intent[] = []
  const jumps: MessageID[] = []
  const row = signal<DialogRow | undefined>(initial)
  /** Answers held back, oldest first. */
  let held: { kind: Intent["kind"]; answer: () => void }[] | undefined
  const core = signal<ResourceValue | undefined>(undefined)
  const connect = (connection: ConnectionState) =>
    core.set({ kind: "core", phase: "ready", connection, storage: "persistent", buildId: "b" })
  connect(connection)
  let subscribed = 0
  const client = {
    intent: (intent: Intent) => {
      sent.push(intent)
      // As the core does: refused without a connection.
      const state = core.peek()
      if (state?.kind === "core" && state.connection !== "connected") {
        const refused: IntentResult = { tx: `t${sent.length}`, status: "rejected", reason: "offline" }
        return Object.assign(Promise.resolve(refused), { tx: refused.tx })
      }
      const ids = intent.kind === "unreadActivity" ? (intent.reactions ? listed.reaction : listed.mention).map(mid) : undefined
      const result: IntentResult = { tx: `t${sent.length}`, status: "confirmed", ...(ids ? { messageIds: ids } : {}) }
      const answer = held
        ? new Promise<IntentResult>((resolve) => held!.push({ kind: intent.kind, answer: () => resolve(result) }))
        : Promise.resolve(result)
      return Object.assign(answer, { tx: result.tx })
    },
    store: { waitFor: async () => undefined },
    subscribe: () => {
      subscribed++
      return { resource: core, unsubscribe: () => void subscribed-- }
    },
  }
  const activity = new ChatActivity({ chatId, dialog: row, client: client as never, jumpTo: (id) => void jumps.push(id) })
  /** Hold answers back from now on. Returns what lets the oldest of a kind go. */
  const hold = () => {
    held = []
    return (kind: "unreadActivity" | "readActivity") => {
      const [first] = held!.splice(held!.findIndex((one) => one.kind === kind), 1)
      first!.answer()
      return flush()
    }
  }
  return { activity, sent, jumps, row, connect, hold, listed, client, subscribed: () => subscribed }
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

describe("ChatActivity", () => {
  it("lists the unread messages when a count changes, goes to the oldest and reads it", async () => {
    const s = setup({ mention: [7, 8], reaction: [4] })
    await flush()
    expect(s.activity.mentions.peek()).toBe(2)
    expect(s.sent.filter((intent) => intent.kind === "unreadActivity")).toEqual([
      { kind: "unreadActivity", chatId },
      { kind: "unreadActivity", chatId, reactions: true },
    ])
    await s.activity.next("mention")
    expect(s.jumps).toEqual([mid(7)])
    expect(s.sent.at(-1)).toEqual({ kind: "readActivity", chatId, messageIds: [mid(7)] })
    // The next tap moves on while the server's update is on its way.
    await s.activity.next("mention")
    expect(s.jumps).toEqual([mid(7), mid(8)])
    await s.activity.next("reaction")
    expect(s.jumps.at(-1)).toBe(mid(4))
  })

  it("marks all of a kind read, and lists nothing once the count is zero", async () => {
    const s = setup({ mention: [7], reaction: [] })
    await flush()
    s.activity.markAllRead("mention")
    expect(s.activity.mentions.peek()).toBe(0)
    expect(s.sent.at(-1)).toEqual({ kind: "readActivity", chatId, messageIds: [mid(7)], allMentions: true })
    const before = s.sent.length
    s.row.set(dialog(0, 0))
    await flush()
    expect(s.sent.length).toBe(before)
    await s.activity.next("mention")
    expect(s.jumps).toEqual([])
  })

  it("lists the unread messages once the connection comes up, for a chat opened before it", async () => {
    const s = setup({ mention: [7], reaction: [4] }, "connecting")
    await flush()
    expect(s.sent).toEqual([])
    s.connect("connected")
    await flush()
    expect(s.sent.map((intent) => intent.kind)).toEqual(["unreadActivity", "unreadActivity"])
    await s.activity.next("mention")
    expect(s.jumps).toEqual([mid(7)])
  })

  it("reads a message again after its read failed: the next connection lists it, nothing in between does", async () => {
    const s = setup({ mention: [7], reaction: [] })
    await flush()
    s.connect("waitingForNetwork")
    await s.activity.next("mention")
    await flush()
    const reads = () => s.sent.filter((intent) => intent.kind === "readActivity").length
    expect(reads()).toBe(1)
    const before = s.sent.length
    await flush()
    expect(s.sent.length).toBe(before)
    s.connect("connected")
    await flush()
    await s.activity.next("mention")
    expect(s.jumps).toEqual([mid(7), mid(7)])
    expect(reads()).toBe(2)
  })

  it("counts down as they are read, not when the server has answered", async () => {
    const s = setup({ mention: [7, 8], reaction: [] })
    await flush()
    const answer = s.hold()
    void s.activity.next("mention")
    expect(s.activity.mentions.peek()).toBe(1)
    // The server's count comes, and with it the list again: the same.
    s.listed.mention = [8]
    s.row.set(dialog(1))
    expect(s.activity.mentions.peek()).toBe(1)
    await answer("readActivity")
    await answer("unreadActivity")
    expect(s.activity.mentions.peek()).toBe(1)
  })

  it("shows the button again when marking all as read fails", async () => {
    const s = setup({ mention: [7, 8], reaction: [] })
    await flush()
    s.connect("waitingForNetwork")
    s.activity.markAllRead("mention")
    expect(s.activity.mentions.peek()).toBe(0)
    await flush()
    expect(s.activity.mentions.peek()).toBe(2)
  })

  it("a list from before a read does not bring its message back, and one from after it does", async () => {
    const s = setup({ mention: [7], reaction: [] }, "connected", dialog(1))
    await flush()
    const answer = s.hold()
    void s.activity.next("mention")
    // Another mention, before the server has the read.
    s.listed.mention = [7, 8]
    s.row.set(dialog(2))
    await answer("unreadActivity")
    expect(s.activity.mentions.peek()).toBe(1)
    // The read is done, and somebody has edited a mention into that message since: it is asked for once more.
    await answer("readActivity")
    await answer("unreadActivity")
    expect(s.activity.mentions.peek()).toBe(2)
    expect(s.sent.filter((intent) => intent.kind === "unreadActivity")).toHaveLength(3)
  })

  it("shows the count as it is while the messages cannot be listed", async () => {
    const s = setup({ mention: [7], reaction: [] }, "connecting", undefined)
    await flush()
    s.row.set(dialog(3))
    await flush()
    expect(s.activity.mentions.peek()).toBe(3)
  })

  it("counts what is beyond the list's end", async () => {
    const s = setup({ mention: Array.from({ length: 100 }, (_, i) => i + 1), reaction: [] }, "connected", dialog(120))
    await flush()
    expect(s.activity.mentions.peek()).toBe(120)
    await s.activity.next("mention")
    expect(s.activity.mentions.peek()).toBe(119)
  })

  it("lets go of the core's state on dispose", () => {
    const s = setup({ mention: [7], reaction: [] })
    expect(s.subscribed()).toBe(1)
    s.activity.dispose()
    expect(s.subscribed()).toBe(0)
  })
})

describe("messages on screen", () => {
  afterEach(() => {
    vi.useRealTimers()
    document.body.replaceChildren()
  })

  /** A message area 100 px high; each message is 20 px, at its number of pixels from the top. */
  const area = (activity: ChatActivity, ...ids: number[]) => {
    const root = document.createElement("div")
    const box = (top: number, height: number) => ({ top, bottom: top + height, height }) as DOMRect
    root.getBoundingClientRect = () => box(0, 100)
    const at = new Map<number, number>()
    for (const id of ids) {
      const row = document.createElement("div")
      row.setAttribute("data-message-id", String(id))
      at.set(id, id)
      row.getBoundingClientRect = () => box(at.get(id)!, 20)
      root.append(row)
    }
    document.body.append(root)
    return { stop: activity.watch(root), scrollTo: (id: number, top: number) => void at.set(id, top) }
  }
  const reads = (sent: Intent[]) => sent.flatMap((intent) => (intent.kind === "readActivity" ? [intent.messageIds] : []))

  it("a reaction to a message in view shows no button, and is read after 200 ms; so is the next one to it", async () => {
    vi.useFakeTimers()
    const s = setup({ mention: [], reaction: [] }, "connected", dialog(0, 0))
    area(s.activity, 10)
    const shown: number[] = []
    const stop = effect(() => void shown.push(s.activity.reactions.get()))
    for (const round of [1, 2]) {
      s.listed.reaction = [10]
      s.row.set(dialog(0, 1))
      await vi.advanceTimersByTimeAsync(150)
      expect(reads(s.sent)).toHaveLength(round - 1)
      await vi.advanceTimersByTimeAsync(100)
      expect(reads(s.sent)).toEqual(Array(round).fill([mid(10)]))
      s.listed.reaction = []
      s.row.set(dialog(0, 0))
      await vi.advanceTimersByTimeAsync(10)
    }
    expect(new Set(shown)).toEqual(new Set([0]))
    stop()
  })

  it("one out of view is counted until it has been in view for 200 ms, and one that only passes by still is", async () => {
    vi.useFakeTimers()
    const s = setup({ mention: [500, 600], reaction: [] }, "connected", dialog(2))
    const { scrollTo } = area(s.activity, 500, 600)
    await vi.advanceTimersByTimeAsync(300)
    expect(s.activity.mentions.peek()).toBe(2)
    scrollTo(500, 50)
    await vi.advanceTimersByTimeAsync(100)
    scrollTo(500, 500)
    await vi.advanceTimersByTimeAsync(400)
    expect(s.activity.mentions.peek()).toBe(2)
    expect(reads(s.sent)).toEqual([])
    scrollTo(600, 50)
    await vi.advanceTimersByTimeAsync(300)
    expect(s.activity.mentions.peek()).toBe(1)
    expect(reads(s.sent)).toEqual([[mid(600)]])
    // A click goes to the one that is not in view.
    await s.activity.next("mention")
    expect(s.jumps).toEqual([mid(500)])
  })

  it("nothing is seen while nobody looks at the page", async () => {
    vi.useFakeTimers()
    const s = setup({ mention: [], reaction: [10] }, "connected", dialog(0, 1))
    let looking = false
    const activity = new ChatActivity({ chatId, dialog: s.row, client: s.client as never, jumpTo: () => {}, attentive: () => looking })
    area(activity, 10)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(activity.reactions.peek()).toBe(1)
    expect(reads(s.sent)).toEqual([])
    looking = true
    await vi.advanceTimersByTimeAsync(300)
    expect(activity.reactions.peek()).toBe(0)
    expect(reads(s.sent)).toEqual([[mid(10)]])
  })
})
