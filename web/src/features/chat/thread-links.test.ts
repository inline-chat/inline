import type { ChatRow } from "@inline/core-protocol"
import type { ChatID, UserID } from "@inline/ids"
import { describe, expect, it } from "vitest"
import { MATCHED_THREADS, RECENT_THREADS, threadCandidates, threadLinkTitle, threadNumberCandidates } from "./thread-links"

const chat = (id: number, title: string | undefined, date: number, extra: Partial<ChatRow> = {}): ChatRow =>
  ({ kind: "chat", id: String(id) as ChatID, ...(title ? { title } : {}), lastActivityDate: date, ...extra }) as ChatRow

describe("threadCandidates", () => {
  const chats = [
    chat(1, "Launch plan", 10),
    chat(2, "Plan the launch", 30),
    chat(3, "Design review", 20),
    chat(4, undefined, 5, { peerUserId: "9" as UserID }),
    chat(5, "Launch reply", 40, { parentChatId: "1" as ChatID }),
    chat(6, undefined, 50),
  ]

  it("offers titled threads only, latest activity first, without the chat being written in", () => {
    expect(threadCandidates(chats, "").map((c) => c.id)).toEqual(["2", "3", "1"])
    expect(threadCandidates(chats, "", "2" as ChatID).map((c) => c.id)).toEqual(["3", "1"])
  })

  it("matches every word of the query in the title, in any order, ignoring case", () => {
    expect(threadCandidates(chats, "LAUNCH").map((c) => c.id)).toEqual(["2", "1"])
    expect(threadCandidates(chats, "launch plan").map((c) => c.id)).toEqual(["2", "1"])
    expect(threadCandidates(chats, "review x")).toEqual([])
  })

  it("keeps six recents and eight matches", () => {
    const many = Array.from({ length: 12 }, (_, i) => chat(i + 10, `Thread ${i}`, i))
    expect(threadCandidates(many, "")).toHaveLength(RECENT_THREADS)
    expect(threadCandidates(many, "thread")).toHaveLength(MATCHED_THREADS)
  })

  it("names an untitled thread as the Mac does", () => {
    expect(threadLinkTitle({ title: "  " })).toBe("Untitled")
    expect(threadLinkTitle({ title: "Design" })).toBe("Design")
  })
})

describe("threadNumberCandidates", () => {
  it("matches numbers by prefix, the exact one first, untitled threads included", () => {
    const chats = [chat(1, "Twelve", 10, { number: 12 }), chat(2, undefined, 30, { number: 1 }), chat(3, "Hundred", 20, { number: 120 }), chat(4, "Plain", 40)]
    expect(threadNumberCandidates(chats, "12").map((c) => c.id)).toEqual(["1", "3"])
    expect(threadNumberCandidates(chats, "1").map((c) => c.id)).toEqual(["2", "3", "1"])
    expect(threadNumberCandidates(chats, "9")).toEqual([])
  })
})
