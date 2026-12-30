import { createComposerController } from "@inline/composer"
import type { IntentResult } from "@inline/core-protocol"
import { chatId, spaceId, userId } from "@inline/ids"
import { AccountSession } from "@inline/view/features"
import type { VoiceRecorderEnv } from "@inline/platform"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { testHarness, type TestHarness } from "../chat-info/testing"
import { SessionAttachments } from "../chat/chat-attachments"
import { VoiceMessage } from "../chat/voice-message"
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

  it("goes where it is opened when the people picked are not in the thread: everyone in the space is", () => {
    h.core.setSpaces([space("3"), space("4")])
    thread.people.toggle(userId("2"))
    thread.choose(spaceId("3"))
    thread.setPublic(true)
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

describe("who is in a new thread", () => {
  const user = (id: string, firstName: string) => ({ kind: "user" as const, id: userId(id), firstName })
  const mention = (id: string) => ({ type: "mention", userId: userId(id) }) as const
  const group = (id: string) => ({ type: "groupMention", groupId: id }) as const
  const member = (id: string) => ({ userId: userId(id) })
  const design = { kind: "userGroup" as const, id: "4", spaceId: spaceId("3"), name: "Design", memberCount: 2, userIds: [userId("2")], currentUserIsMember: false }
  beforeEach(async () => {
    h.core.setUsers([user("1", "Mo"), user("2", "Dena"), user("5", "Sam")])
    h.core.setSpaces([space("3")])
    h.core.setSpaceMembers(spaceId("3"), [member("1"), member("2")])
    h.core.setGroups([design])
    h.core.setConnection("connected")
    await h.flush()
  })
  const inSpace = (isPublic = false) => {
    thread.choose(spaceId("3"))
    thread.setPublic(isPublic)
  }

  it("is private in a space until it is made public, and says which to the server", async () => {
    const composer = pane()
    for (const isPublic of [false, true]) {
      inSpace(isPublic)
      thread.people.toggle(userId("2"))
      composer.insertText("Launch")
      await finish(composer.send())
    }
    expect(h.core.intentsOf("createThread")).toEqual([
      { kind: "createThread", placeholderTitle: "Launch", spaceId: "3", isPublic: false, participantIds: ["2"] },
      { kind: "createThread", placeholderTitle: "Launch", spaceId: "3", isPublic: true },
    ])
    composer.dispose()
  })

  it("has who was picked and who is mentioned, each once, and says their names", async () => {
    const composer = pane()
    thread.people.toggle(userId("2"))
    composer.insertAtom(mention("2"), "@Dena")
    composer.insertAtom(mention("5"), "@Sam")
    composer.insertAtom(mention("1"), "@Mo")
    composer.flushDraft()
    const reading = [userId("2"), userId("5")].map((id) => h.client.subscribe({ kind: "user", userId: id }))
    await h.flush()
    expect(thread.names.peek()).toEqual(["Dena", "Sam"])
    await finish(composer.send())
    expect(h.core.intentsOf("createThread")).toMatchObject([{ participantIds: ["2", "5"] }])
    expect(thread.names.peek()).toEqual([])
    for (const user of reading) user.unsubscribe()
    composer.dispose()
  })

  it("does not ask for somebody who is not in the space, and keeps the message", async () => {
    inSpace()
    const composer = pane()
    composer.insertAtom(mention("5"), "@Sam")
    composer.flushDraft()
    const sam = h.client.subscribe({ kind: "user", userId: userId("5") })
    await h.flush()
    await composer.send()
    expect(h.core.intents).toEqual([])
    expect(composer.error.peek()).toBe("Sam isn't in Space 3, so can't be in its threads. Choose Home, or take them out.")
    // Everyone in the space reads a public one; a mention adds nobody.
    thread.setPublic(true)
    await finish(composer.send())
    expect(h.core.intentsOf("createThread")).toEqual([expect.not.objectContaining({ participantIds: expect.anything() })])
    sam.unsubscribe()
    composer.dispose()
  })

  it("says so before a voice message is recorded, not after", async () => {
    inSpace()
    h.core.setSpaceMembers(spaceId("3"), [member("1")])
    thread.people.toggle(userId("2"))
    await h.flush()
    const getUserMedia = vi.fn(() => Promise.reject(new Error("not here")))
    const voice = new VoiceMessage({
      client: h.client,
      userId: userId("1"),
      chatId: thread.voiceChat(() => {}),
      refusal: () => thread.voiceRefusal(),
      env: { mediaDevices: { getUserMedia }, isTypeSupported: () => true } as unknown as VoiceRecorderEnv,
    })
    await voice.start()
    expect(voice.error.peek()).toMatch("in Space 3, so can't be in its threads. Choose Home, or take them out.")
    expect(getUserMedia).not.toHaveBeenCalled()
    thread.choose(undefined)
    await voice.start()
    expect(getUserMedia).toHaveBeenCalledOnce()
    voice.dispose()
  })

  it("leaves it to the server while the space's members are not all known", async () => {
    h.core.setSpaceMembers(spaceId("3"), [member("1")], { complete: false })
    inSpace()
    const composer = pane()
    composer.insertAtom(mention("5"), "@Sam")
    composer.flushDraft()
    await h.flush()
    await finish(composer.send())
    expect(h.core.intentsOf("createThread")).toMatchObject([{ participantIds: ["5"] }])
    composer.dispose()
  })

  it("adds a mentioned group before the message goes out", async () => {
    inSpace()
    const reading = h.client.subscribe({ kind: "userGroups", spaceId: spaceId("3") })
    const composer = pane()
    composer.insertAtom(group("4"), "@Design")
    await h.flush()
    const sent = composer.send()
    await h.flush()
    // Not with an ID kept for it: the group goes into a thread the server has.
    expect(h.core.intents.map(({ intent }) => intent.kind)).toEqual(["createThread"])
    await answer({ status: "confirmed", created: { chatId: chatId("9") } })
    expect(h.core.intentsOf("addChatParticipants")).toEqual([{ kind: "addChatParticipants", chatId: "9", userIds: [], groupIds: ["4"] }])
    expect(h.core.intentsOf("sendText")).toEqual([])
    await answer({ status: "rejected", reason: "server", message: "You can't add this group." } as never)
    await sent
    expect([composer.error.peek(), made]).toEqual(["You can't add this group.", []])
    // Tried again, it is the same thread.
    const again = composer.send()
    await answer({ status: "confirmed" })
    await finish(again)
    expect(h.core.intents.map(({ intent }) => intent.kind)).toEqual(["createThread", "addChatParticipants", "addChatParticipants", "sendText"])
    expect(made).toEqual(["9"])
    reading.unsubscribe()
    composer.dispose()
  })

  it("makes a thread of its own for a message sent while the one before it waits for its group", async () => {
    inSpace()
    const reading = h.client.subscribe({ kind: "userGroups", spaceId: spaceId("3") })
    const composer = pane()
    composer.insertAtom(group("4"), "@Design")
    await h.flush()
    const first = composer.send()
    await answer({ status: "confirmed", created: { chatId: chatId("9") } })
    // The group is being added. The next message is not for it.
    h.core.threadId = chatId("10")
    composer.insertText("Only for me")
    await finish(composer.send())
    expect(h.core.intentsOf("sendText")).toMatchObject([{ chatId: "10", text: "Only for me" }])
    const adding = h.core.intents.find(({ intent }) => intent.kind === "addChatParticipants")!
    h.core.publish([{ tx: adding.tx, status: "rejected", reason: "server" } as never])
    await h.flush()
    await first
    // Tried again it goes to its own thread, not to the other's.
    const again = composer.send()
    await answer({ status: "confirmed" })
    await finish(again)
    expect(h.core.intentsOf("createThread")).toHaveLength(2)
    expect(h.core.intentsOf("sendText").at(-1)).toMatchObject({ chatId: "9" })
    reading.unsubscribe()
    composer.dispose()
  })

  it("says so when a mentioned group cannot be added: offline, or another space's", async () => {
    const reading = h.client.subscribe({ kind: "userGroups", spaceId: spaceId("3") })
    const composer = pane()
    composer.insertAtom(group("4"), "@Design")
    await h.flush()
    await composer.send()
    expect(composer.error.peek()).toMatch(/^A group mentioned here belongs to another space/)
    inSpace()
    h.core.setConnection("connecting")
    await h.flush()
    await composer.send()
    expect(composer.error.peek()).toMatch(/^You're offline/)
    expect(h.core.intents).toEqual([])
    reading.unsubscribe()
    composer.dispose()
  })
})

describe("what else New Thread sends", () => {
  const withFiles = () => {
    thread.dispose()
    const attachments = new SessionAttachments({ client: h.client, userId: userId("1") })
    thread = new NewThread(session, { attachments })
    return attachments
  }

  it("makes no thread for a file that could not be read, and keeps the file", async () => {
    const attachments = withFiles()
    const composer = pane()
    h.core.intentMode = "storageFull"
    composer.pasteFiles([new File(["x"], "notes.pdf", { type: "application/pdf" })])
    await h.flush()
    expect([attachments.unsaved, composer.canSend.peek()]).toEqual([true, true])
    h.core.intentMode = "hold"
    await finish(composer.send())
    expect(composer.error.peek()).toBe("attachmentFailed")
    expect(h.core.intentsOf("createThread")).toEqual([])
    expect(attachments.forNewThread().items.peek()).toHaveLength(1)
    composer.dispose()
    attachments.dispose()
  })

  it("makes the thread for a voice message, which goes into it", async () => {
    const sentTo: string[] = []
    const voice = thread.voiceChat((id) => made.push(id))
    await finish(voice(async (id) => (sentTo.push(id), true)))
    expect(h.core.intentsOf("createThread")).toEqual([{ kind: "createThread", placeholderTitle: "Message" }])
    expect([sentTo, made]).toEqual([["9"], ["9"]])
    const untaken = voice(async () => false)
    await h.flush()
    expect([await untaken, made]).toEqual([{ sent: false }, ["9"]])
  })

  it("says why the thread for a voice message could not be made", async () => {
    const voice = new VoiceMessage({ client: h.client, userId: userId("1"), chatId: thread.voiceChat(() => {}), env: {} as VoiceRecorderEnv })
    const recording = { blob: new Blob(["x"]), fileName: "voice.webm", mimeType: "audio/webm", durationMs: 2000, waveform: new Uint8Array() }
    vi.spyOn(voice.recorder, "stop").mockResolvedValue(recording as never)
    h.core.threadId = undefined
    h.core.intentMode = "confirm"
    const { intent } = h.client
    vi.spyOn(h.client, "intent").mockImplementation((sent) => {
      h.core.intentMode = sent.kind === "createThread" ? "offline" : "confirm"
      return intent.call(h.client, sent)
    })
    const sent = voice.send()
    await finish(sent)
    expect([await sent, h.core.intentsOf("sendMedia")]).toEqual([false, []])
    expect(voice.error.peek()).toMatch(/^Couldn't start the thread/)
  })

  it("sends silently, and the thread goes on that way", async () => {
    const composer = pane()
    thread.silent.set(true)
    composer.insertText("Launch")
    await finish(composer.send())
    expect(h.core.intentsOf("sendText")).toMatchObject([{ text: "Launch", silent: true }])
    expect(session.drafts.silent(chatId("9")).peek()).toBe(true)
    composer.dispose()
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
    let isPublic = false
    let isSilent = false
    const flushes = new Set<() => void>()
    const keeping = {
      read: () => (kept ? (JSON.parse(kept) as KeptNewThread) : undefined),
      write: (state: KeptNewThread | undefined) => {
        kept = state && JSON.stringify(state)
        return true
      },
      readPublic: () => isPublic,
      writePublic: (on: boolean) => void (isPublic = on),
      readSilent: () => isSilent,
      writeSilent: (on: boolean) => void (isSilent = on),
      onFlush: (flush: () => void) => {
        flushes.add(flush)
        return () => flushes.delete(flush)
      },
    }
    const open = () => {
      thread.dispose()
      thread = new NewThread(session, { keeping })
      const composer = pane()
      thread.follow(composer)
      return composer
    }
    return { open, keeping, hide: () => flushes.forEach((flush) => flush()), kept: () => kept, write: keeping.write }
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

  it("says the names of the space and of who is mentioned from the first frame, before the device has answered", async () => {
    const page = device()
    h.core.setUsers([{ kind: "user", id: userId("2"), firstName: "Sara" }])
    h.core.setSpaces([space("7")])
    await h.flush()
    const first = page.open()
    thread.choose(spaceId("7"))
    first.insertAtom({ type: "mention", userId: userId("2") }, "@Sara")
    first.insertAtom({ type: "groupMention", groupId: "4" }, "@Design team")
    first.dispose()
    const names = () => [thread.spaceName.peek(), thread.names.peek()]
    const shown = ["Space 7", ["Sara", "Design team"]]
    expect(names()).toEqual(shown)
    page.hide()
    // The next page starts with nothing in its store.
    const next = testHarness({ me: userId("1") })
    next.core.autoAnswer = false
    const later = new AccountSession({ userId: userId("1"), token: "t", connect: () => ({ core: next.core.endpoint, client: next.client, close: () => {} }), clock: next.time })
    thread.dispose()
    thread = new NewThread(later, { keeping: page.keeping })
    expect(names()).toEqual(shown)
    // Home has no name to keep, and another space has not this one's.
    thread.choose(spaceId("8"))
    expect(thread.spaceName.peek()).toBeUndefined()
    thread.dispose()
    next.dispose()
    thread = new NewThread(session)
  })

  it("has whether the last thread in a space was public", () => {
    const page = device()
    page.open()
    h.core.setSpaces([space("3")])
    thread.setPublic(true)
    page.open()
    thread.choose(spaceId("3"))
    expect(thread.isPublic.peek()).toBe(true)
    // One at Home never is.
    thread.choose(undefined)
    expect(thread.isPublic.peek()).toBe(false)
  })

  it("still sends silently, once that was chosen, until it is turned off", async () => {
    const page = device()
    page.open()
    thread.composerOptions(() => {}).silent!.set(true)
    const composer = page.open()
    expect(thread.silent.peek()).toBe(true)
    composer.insertText("Launch")
    await finish(composer.send())
    expect(h.core.intentsOf("sendText")).toMatchObject([{ text: "Launch", silent: true }])
    thread.composerOptions(() => {}).silent!.set(false)
    page.open()
    expect(thread.silent.peek()).toBe(false)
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
