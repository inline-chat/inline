import { chatId, spaceId, userId } from "@inline/ids"
import { AccountSession, type ActionNotice } from "@inline/view/features"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { testHarness, type TestHarness } from "../features/chat-info/testing"
import { createThread } from "./quick-search-session"

const here = { kind: "chat", chatId: chatId("5") } as const
const design = spaceId("3")
let h: TestHarness
let session: AccountSession
let told: ActionNotice[]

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
  told = []
})
afterEach(() => h.dispose())

const create = () => createThread(session, design, "Standup", (notice) => told.push(notice))
const answer = async (result: { status: "confirmed"; created: object } | { status: "rejected"; reason: "server"; message: string }) => {
  await h.flush()
  h.core.publish([{ tx: h.core.intents.at(-1)!.tx, ...result }])
  await h.flush()
}
const shown = () => session.workspace.focusedDestination.peek()

describe("Create in Quick Search", () => {
  it("opens the thread once the server has made it", async () => {
    const created = create()
    expect(h.core.intentsOf("createThread")).toEqual([{ kind: "createThread", title: "Standup", spaceId: "3" }])
    expect(shown()).toEqual(here)
    await answer({ status: "confirmed", created: { chatId: chatId("9") } })
    await created
    expect(shown()).toEqual({ kind: "chat", chatId: "9" })
    expect(told).toEqual([])
  })

  it("says why when the server will not make it, and opens New Thread in that space", async () => {
    const created = create()
    await answer({ status: "rejected", reason: "server", message: "A thread with that name already exists." })
    await created
    expect(told).toMatchObject([{ title: "Couldn't create the thread", text: "A thread with that name already exists.", tone: "error" }])
    expect(shown()).toEqual({ kind: "newThread", spaceId: "3" })
  })

  it("leaves what is on screen when the viewer went elsewhere first", async () => {
    const created = create()
    const elsewhere = { kind: "chat", chatId: chatId("6") } as const
    session.workspace.open(elsewhere)
    await answer({ status: "confirmed", created: { chatId: chatId("9") } })
    await created
    expect(shown()).toEqual(elsewhere)
  })
})
