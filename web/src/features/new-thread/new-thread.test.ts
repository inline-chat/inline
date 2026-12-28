import { createComposerController } from "@inline/composer"
import type { IntentResult } from "@inline/core-protocol"
import { chatId, spaceId, userId } from "@inline/ids"
import { AccountSession } from "@inline/view/features"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { testHarness, type TestHarness } from "../chat-info/testing"
import { NewThread, placeholderTitle } from "./new-thread"

const space = (id: string) => ({ kind: "space" as const, id: spaceId(id), name: `Space ${id}` })
let h: TestHarness
let session: AccountSession
let thread: NewThread
let made: string[]
beforeEach(() => {
  h = testHarness({ me: userId("1") })
  session = new AccountSession({
    userId: userId("1"),
    token: "t",
    connect: () => ({ core: h.core.endpoint, client: h.client, close: () => {} }),
    clock: h.time,
  })
  thread = new NewThread(session)
  h.core.intentMode = "hold"
  h.core.threadId = chatId("9")
  made = []
})
afterEach(() => {
  thread.dispose()
  h.dispose()
})
/** A pane's composer, as the pane makes it. */
const pane = () => createComposerController({ ...thread.composerOptions((id) => made.push(id)), safeUrl: () => null, platform: "mac" })
const answer = async (result: Omit<IntentResult, "tx">) => {
  await h.flush()
  h.core.publish([{ tx: h.core.intents.at(-1)!.tx, ...result } as IntentResult])
  await h.flush()
}

/** The core answers in frames. */
const finish = async (sent: Promise<unknown>) => {
  await h.flush()
  await sent
}

describe("New Thread", () => {
  it("waits for the server to make the thread when there is no ID to use yet", async () => {
    h.core.threadId = undefined
    const composer = pane()
    composer.insertText("Launch")
    const sent = composer.send()
    await h.flush()
    expect(h.core.intentsOf("sendText")).toEqual([])
    expect(thread.unsaved).toBe(true)
    await answer({ status: "confirmed", created: { chatId: chatId("9") } })
    await finish(sent)
    expect(h.core.intentsOf("sendText")).toMatchObject([{ chatId: "9", text: "Launch" }])
    expect(made).toEqual(["9"])
    composer.dispose()
  })

  it("makes the thread and sends the message into it, before the server has answered", async () => {
    const composer = pane()
    composer.insertText("Launch  plan\nfor Monday")
    thread.people.toggle(userId("2"))
    await finish(composer.send())
    expect(h.core.intentsOf("createThread")).toEqual([{ kind: "createThread", placeholderTitle: "Launch plan for Monday", participantIds: ["2"] }])
    expect(h.core.intentsOf("sendText")).toMatchObject([{ chatId: "9", text: "Launch  plan\nfor Monday" }])
    expect(made).toEqual(["9"])
    expect([composer.doc.peek().text, thread.people.pickedIds.peek(), thread.unsaved]).toEqual(["", [], false])
    composer.dispose()
  })

  it("keeps the text and the people when it is refused, and says why", async () => {
    const composer = pane()
    composer.insertText("Launch")
    thread.people.toggle(userId("2"))
    h.core.threadId = undefined
    const sent = composer.send()
    await answer({ status: "rejected", reason: "server", message: "You can't add this person." } as never)
    await sent
    expect([composer.doc.peek().text, thread.people.pickedIds.peek(), made]).toEqual(["Launch", ["2"], []])
    expect(composer.error.peek()).toBe("You can't add this person.")
    expect(h.core.intentsOf("sendText")).toEqual([])
    composer.dispose()
  })

  it("does not make a second thread when only the message was refused", async () => {
    const composer = pane()
    composer.insertText("Launch")
    const first = composer.send()
    // The thread's request is out; the device is full by the time of the message's.
    await Promise.resolve()
    h.core.intentMode = "storageFull"
    await finish(first)
    expect([composer.doc.peek().text, made]).toEqual(["Launch", []])
    h.core.intentMode = "hold"
    await finish(composer.send())
    expect([h.core.intentsOf("createThread").length, h.core.intentsOf("sendText").length, made]).toEqual([1, 2, ["9"]])
    composer.dispose()
  })

  it("makes no thread for a message that is too long", async () => {
    const composer = pane()
    composer.insertText("a".repeat(100_001))
    await composer.send()
    expect([h.core.intents, composer.error.peek()]).toEqual([[], "tooLong"])
    composer.dispose()
  })

  it("has the text again after its pane was left, also when the message came back refused meanwhile", async () => {
    let composer = pane()
    composer.insertText("Launch")
    composer.dispose()
    composer = pane()
    expect(composer.doc.peek().text).toBe("Launch")
    h.core.threadId = undefined
    const sent = composer.send()
    composer.dispose()
    await answer({ status: "rejected", reason: "server" } as never)
    await sent
    expect(thread.unsaved).toBe(true)
    composer = pane()
    expect(composer.doc.peek().text).toBe("Launch")
    composer.dispose()
  })

  it("takes the space it is opened for, once, and keeps a later choice", () => {
    h.core.setSpaces([space("3"), space("4")])
    thread.openedFor(spaceId("3"))
    expect(thread.where.peek()).toBe("3")
    thread.choose(undefined)
    thread.openedFor(spaceId("3"))
    thread.openedFor(undefined)
    expect(thread.where.peek()).toBeUndefined()
    thread.openedFor(spaceId("4"))
    expect(thread.where.peek()).toBe("4")
  })

  it("takes the space every time it is opened for it, also after another place was chosen; a return keeps the choice", () => {
    h.core.setSpaces([space("3")])
    const { workspace } = session
    workspace.open({ kind: "newThread", spaceId: spaceId("3") })
    expect(thread.where.peek()).toBe("3")
    thread.choose(undefined)
    workspace.open({ kind: "settings" })
    workspace.back()
    expect(thread.where.peek()).toBeUndefined()
    workspace.open({ kind: "newThread", spaceId: spaceId("3") })
    expect(thread.where.peek()).toBe("3")
  })

  it("opened at Home, leaves the space it was opened for before, and keeps one chosen on the page", () => {
    h.core.setSpaces([space("3"), space("4")])
    const { workspace } = session
    workspace.open({ kind: "newThread", spaceId: spaceId("3") })
    workspace.open({ kind: "settings" })
    workspace.open({ kind: "newThread" })
    expect(thread.where.peek()).toBeUndefined()
    thread.choose(spaceId("4"))
    workspace.open({ kind: "settings" })
    workspace.open({ kind: "newThread" })
    expect(thread.where.peek()).toBe("4")
  })

  it("goes to Home, as the page says, once the space chosen was left", async () => {
    h.core.setSpaces([space("3")])
    thread.choose(spaceId("3"))
    await h.flush()
    expect(thread.where.peek()).toBe("3")
    h.core.setSpaces([])
    await h.flush()
    expect(thread.where.peek()).toBeUndefined()
  })
})

it("names the thread after its message, on one line", () => {
  expect(placeholderTitle("  a\n\n b ")).toBe("a b")
  expect(placeholderTitle("👋".repeat(70))).toBe("👋".repeat(60))
  expect(placeholderTitle("\n")).toBe("Message")
})
