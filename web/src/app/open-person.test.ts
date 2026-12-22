import { chatId, userId } from "@inline/ids"
import { AccountSession } from "@inline/view/features"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { testHarness, type TestHarness } from "../features/chat-info/testing"
import { openPerson } from "./open-person"

const here = { kind: "chat", chatId: chatId("5") } as const
const dena = userId("2")
let h: TestHarness
let session: AccountSession

beforeEach(() => {
  h = testHarness({ me: userId("1") })
  session = new AccountSession({
    userId: userId("1"),
    token: "t",
    connect: () => ({ core: h.core.endpoint, client: h.client, close: () => {} }),
    clock: h.time,
  })
  h.core.intentMode = "hold"
  session.workspace.open(here)
})
afterEach(() => h.dispose())

const answer = async (result: { status: "confirmed"; created: object } | { status: "rejected"; reason: "offline" }) => {
  await h.flush()
  h.core.publish([{ tx: h.core.intents.at(-1)!.tx, ...result }])
  await h.flush()
}
const shown = () => session.workspace.focusedDestination.peek()

describe("openPerson", () => {
  it("opens the viewer's chat with the person", async () => {
    const opened = openPerson(session, dena)
    await answer({ status: "confirmed", created: { chatId: chatId("9") } })
    await opened
    expect(h.core.intentsOf("openDirectChat")).toEqual([{ kind: "openDirectChat", userId: dena }])
    expect(shown()).toEqual({ kind: "chat", chatId: "9" })
  })

  it("opens their profile when there is no chat to open", async () => {
    const opened = openPerson(session, dena)
    await answer({ status: "rejected", reason: "offline" })
    await opened
    expect(shown()).toEqual({ kind: "user", userId: dena })
  })

  it("opens their profile when the server does not answer soon, and stays there when it does", async () => {
    vi.useFakeTimers()
    try {
      const opened = openPerson(session, dena)
      await vi.advanceTimersByTimeAsync(1_900)
      expect(shown()).toEqual(here)
      await vi.advanceTimersByTimeAsync(100)
      await opened
      expect(shown()).toEqual({ kind: "user", userId: dena })
      await answer({ status: "confirmed", created: { chatId: chatId("9") } })
      expect(shown()).toEqual({ kind: "user", userId: dena })
    } finally {
      vi.useRealTimers()
    }
  })

  it("leaves what is on screen when the viewer went elsewhere first", async () => {
    const opened = openPerson(session, dena)
    const elsewhere = { kind: "chat", chatId: chatId("6") } as const
    session.workspace.open(elsewhere)
    await answer({ status: "confirmed", created: { chatId: chatId("9") } })
    await opened
    expect(shown()).toEqual(elsewhere)
  })
})
