import type { ChatRow, Intent, IntentResult, MemberRow } from "@inline/core-protocol"
import type { ChatID, SpaceID, UserID } from "@inline/ids"
import { describe, expect, it } from "vitest"
import { ClearHistoryForm } from "./clear-history"
import { canClearHistory } from "./clear-history-rule"

const me = "5" as UserID
const chatId = "71" as ChatID
const spaceId = "3" as SpaceID

const thread = (extra: Partial<ChatRow> = {}): ChatRow => ({ kind: "chat", id: chatId, spaceId, createdBy: "9" as UserID, ...extra }) as ChatRow
const member = (role: MemberRow["role"]): MemberRow => ({ kind: "member", id: `space:${spaceId}:${me}`, spaceId, userId: me, role }) as MemberRow

const setup = (status: IntentResult["status"] = "confirmed") => {
  const sent: Intent[] = []
  const client = {
    intent: (intent: Intent) => {
      sent.push(intent)
      const result = { tx: `t${sent.length}`, status, ...(status === "rejected" ? { reason: "server" } : {}) } as IntentResult
      return Object.assign(Promise.resolve(result), { tx: result.tx })
    },
    store: { waitFor: async () => undefined },
  }
  const form = new ClearHistoryForm({ client } as never, chatId)
  return { form, sent }
}

describe("canClearHistory", () => {
  it("follows the server: direct chats, the thread's creator, space admins and owners", () => {
    expect(canClearHistory(thread({ peerUserId: "8" as UserID, spaceId: undefined }), me, undefined)).toBe(true)
    expect(canClearHistory(thread({ createdBy: me, spaceId: undefined }), me, undefined)).toBe(true)
    // A space thread's creator must still be in the space.
    expect(canClearHistory(thread({ createdBy: me }), me, member("member"))).toBe(true)
    expect(canClearHistory(thread({ createdBy: me }), me, undefined)).toBe(false)
    expect(canClearHistory(thread(), me, member("admin"))).toBe(true)
    expect(canClearHistory(thread(), me, member("owner"))).toBe(true)
    expect(canClearHistory(thread(), me, member("member"))).toBe(false)
    expect(canClearHistory(thread(), me, undefined)).toBe(false)
    // A home thread someone else made, and reply threads, are not offered.
    expect(canClearHistory(thread({ spaceId: undefined }), me, undefined)).toBe(false)
    expect(canClearHistory(thread({ createdBy: me, spaceId: undefined, parentChatId: "70" as ChatID }), me, undefined)).toBe(false)
    expect(canClearHistory(undefined, me, undefined)).toBe(false)
  })
})

describe("ClearHistoryForm", () => {
  it("keeps 90 days by default, asks once, then sends", async () => {
    const { form, sent } = setup()
    expect(form.keepLastDays.peek()).toBe(90)
    expect(await form.submit()).toBe(false)
    expect(form.confirming.peek()).toBe(true)
    expect(form.confirmation.peek()).toBe("This will delete history older than 90 days from this chat for everyone. This can't be undone.")
    expect(sent).toEqual([])
    expect(await form.submit()).toBe(true)
    expect(sent).toEqual([{ kind: "clearChatHistory", chatId, keepLastDays: 90 }])
    expect(form.confirming.peek()).toBe(false)
  })

  it("changing a choice takes back the confirmation; all, custom days and reply threads go in the intent", async () => {
    const { form, sent } = setup()
    await form.submit()
    form.setRange("all")
    expect(form.confirming.peek()).toBe(false)
    expect(form.confirmation.peek()).toContain("all history")
    form.setRange("custom")
    form.setCustomDays(0)
    expect(form.keepLastDays.peek()).toBe(1)
    form.setCustomDays(12.4)
    form.setDeleteReplyThreads(true)
    await form.submit()
    await form.submit()
    expect(sent).toEqual([{ kind: "clearChatHistory", chatId, keepLastDays: 12, deleteReplyThreads: true }])
  })

  it("says so when the server refuses, and opens fresh after reset", async () => {
    const { form } = setup("rejected")
    form.setRange("7")
    await form.submit()
    expect(await form.submit()).toBe(false)
    expect(form.error.peek()).toBeDefined()
    // The next press asks again, showing the warning rather than the old refusal.
    await form.submit()
    expect(form.confirming.peek()).toBe(true)
    expect(form.error.peek()).toBeUndefined()
    form.reset()
    expect(form.error.peek()).toBeUndefined()
    expect(form.range.peek()).toBe("90")
  })
})
