import type { DialogRow, Intent, IntentResult } from "@inline/core-protocol"
import type { ChatID, MessageID } from "@inline/ids"
import { signal } from "@inline/reactive"
import { describe, expect, it } from "vitest"
import { ChatActivity } from "./chat-activity"

const chatId = "71" as ChatID
const mid = (n: number) => String(n) as MessageID

const dialog = (mentions: number, reactions = 0): DialogRow =>
  ({ kind: "dialog", id: "d", chatId, unreadCount: 0, unreadMark: false, pinned: false, archived: false, open: true, unreadMentionsCount: mentions, unreadReactionsCount: reactions }) as DialogRow

const setup = (listed: { mention: number[]; reaction: number[] }) => {
  const sent: Intent[] = []
  const jumps: MessageID[] = []
  const row = signal<DialogRow | undefined>(dialog(2, 1))
  const client = {
    intent: (intent: Intent) => {
      sent.push(intent)
      const ids = intent.kind === "unreadActivity" ? (intent.reactions ? listed.reaction : listed.mention).map(mid) : undefined
      const result: IntentResult = { tx: `t${sent.length}`, status: "confirmed", ...(ids ? { messageIds: ids } : {}) }
      return Object.assign(Promise.resolve(result), { tx: result.tx })
    },
    store: { waitFor: async () => undefined },
  }
  const activity = new ChatActivity({ chatId, dialog: row, client: client as never, jumpTo: (id) => void jumps.push(id) })
  return { activity, sent, jumps, row }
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
    expect(s.sent.at(-1)).toEqual({ kind: "readActivity", chatId, allMentions: true })
    const before = s.sent.length
    s.row.set(dialog(0, 0))
    await flush()
    expect(s.sent.length).toBe(before)
    await s.activity.next("mention")
    expect(s.jumps).toEqual([])
  })
})
