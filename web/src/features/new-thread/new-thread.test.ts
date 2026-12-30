import { createComposerController } from "@inline/composer"
import type { IntentResult } from "@inline/core-protocol"
import { chatId, spaceId, userId } from "@inline/ids"
import { AccountSession } from "@inline/view/features"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { testHarness, type TestHarness } from "../chat-info/testing"
import { NewThread, placeholderTitle, type KeptNewThread } from "./new-thread"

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

  it("keeps the place of words and people already there, however it is opened again", async () => {
    h.core.setSpaces([space("3"), space("4")])
    const { workspace } = session
    const openIn = (id: string) => workspace.open({ kind: "newThread", spaceId: spaceId(id) })
    workspace.open({ kind: "newThread" })
    thread.people.toggle(userId("2"))
    openIn("3")
    thread.openedFor(spaceId("3"))
    expect(thread.where.peek()).toBeUndefined()
    thread.people.toggle(userId("2"))
    openIn("3")
    expect(thread.where.peek()).toBe("3")
    const composer = pane()
    composer.insertText("Launch")
    composer.flushDraft()
    openIn("4")
    workspace.open({ kind: "newThread" })
    expect(thread.where.peek()).toBe("3")
    await finish(composer.send())
    expect(h.core.intentsOf("createThread")).toMatchObject([{ spaceId: "3" }])
    openIn("4")
    expect(thread.where.peek()).toBe("4")
    composer.dispose()
  })

  it("goes where it is opened when the people picked are not for the space it shows", () => {
    h.core.setSpaces([space("3"), space("4")])
    thread.people.toggle(userId("2"))
    thread.choose(spaceId("3"))
    session.workspace.open({ kind: "newThread", spaceId: spaceId("4") })
    expect(thread.where.peek()).toBe("4")
  })

  it("keeps what is typed while the message before it is on its way", async () => {
    const composer = pane()
    composer.insertText("Launch")
    const sent = composer.send()
    composer.insertText("And then")
    await finish(sent)
    composer.dispose()
    expect(h.core.intentsOf("sendText")).toMatchObject([{ text: "Launch" }])
    const again = pane()
    expect(again.doc.peek().text).toBe("And then")
    again.dispose()
  })

  it("opened for another space during a slow send, is there for the next message, and back when it is refused", async () => {
    h.core.setSpaces([space("3"), space("4")])
    h.core.threadId = undefined
    const open = (id: string) => session.workspace.open({ kind: "newThread", spaceId: spaceId(id) })
    const composer = pane()
    for (const [result, place] of [[{ status: "rejected", reason: "server" }, "3"], [{ status: "confirmed", created: { chatId: chatId("9") } }, "4"]] as const) {
      open("3")
      if (composer.doc.peek().text === "") composer.insertText("Launch")
      const sent = composer.send()
      await h.flush()
      open("4")
      await answer(result)
      await finish(sent)
      expect(thread.where.peek()).toBe(place)
    }
    composer.dispose()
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

describe("New Thread after a reload", () => {
  /** The device, and a page that is closed and opened again. */
  const device = () => {
    let kept: string | undefined
    const flushes = new Set<() => void>()
    const keeping = {
      read: () => (kept ? (JSON.parse(kept) as KeptNewThread) : undefined),
      write: (state: KeptNewThread | undefined) => {
        kept = state && JSON.stringify(state)
        return true
      },
      onFlush: (flush: () => void) => {
        flushes.add(flush)
        return () => flushes.delete(flush)
      },
    }
    const open = () => {
      thread.dispose()
      thread = new NewThread(session, keeping)
      const composer = pane()
      thread.follow(composer)
      return composer
    }
    return { open, hide: () => flushes.forEach((flush) => flush()), kept: () => kept, write: keeping.write }
  }

  it("has the text, the people and the space again, and nothing once it is sent", async () => {
    const page = device()
    h.core.setUsers([{ kind: "user", id: userId("2"), firstName: "Sara" }])
    const sara = h.client.subscribe({ kind: "user", userId: userId("2") })
    const first = page.open()
    first.insertText("Launch")
    thread.people.toggle(userId("2"))
    await h.flush()
    expect(thread.unsaved).toBe(true)
    page.hide()
    expect(thread.unsaved).toBe(false)
    // Found by a search, she is not on the device at the next start.
    sara.unsubscribe()
    const next = page.open()
    expect([next.doc.peek().text, thread.people.pickedIds.peek(), thread.people.pickedPeople.peek().map((person) => person.name)]).toEqual(["Launch", ["2"], ["Sara"]])
    await finish(next.send())
    expect(h.core.intentsOf("createThread")).toMatchObject([{ participantIds: ["2"] }])
    expect(page.kept()).toBeUndefined()

    h.core.setSpaces([space("7")])
    await h.flush()
    thread.choose(spaceId("7"))
    next.insertText("For everyone")
    page.hide()
    page.open()
    expect(thread.where.peek()).toBe("7")
  })

  it("keeps the words of a message on its way until it is made", async () => {
    const page = device()
    h.core.threadId = undefined
    const composer = page.open()
    composer.insertText("Launch")
    page.hide()
    const sent = composer.send()
    await h.flush()
    page.hide()
    expect(page.kept()).toContain("Launch")
    await answer({ status: "confirmed", created: { chatId: chatId("9") } })
    await finish(sent)
    expect(page.kept()).toBeUndefined()
  })

  it("takes nothing away that another tab has written since", async () => {
    const page = device()
    const composer = page.open()
    composer.insertText("Launch")
    page.hide()
    page.write({ text: "Written elsewhere", people: [] })
    await finish(composer.send())
    page.hide()
    expect(page.kept()).toContain("Written elsewhere")
  })
})
