import type { MessageID, UserID } from "@inline/ids"
import { manualTime, signal, type ManualTime } from "@inline/reactive"
import { describe, expect, it } from "vitest"
import {
  collapsed,
  createChatText,
  createComposerController,
  type ComposerEntity,
  type ComposerOptions,
  type KeyInput,
  type SendOutcome,
  type SendRequest,
} from "./index"
import type { PasteModule } from "./clipboard"

const safeUrl = (url: string) => (/^https?:\/\//.test(url) ? url : null)
const msg = (id: string) => id as MessageID

type Deferred = { resolve: (outcome: SendOutcome) => void; reject: (error: unknown) => void }

/** A controller with a virtual clock, a recording draft store and a send the test settles by hand. */
const setup = (overrides: Partial<ComposerOptions> = {}) => {
  const time: ManualTime = manualTime()
  const saves: { text: string; revision: number; entities: unknown[]; unseen?: unknown }[] = []
  const sent: SendRequest[] = []
  const pending: Deferred[] = []
  const controller = createComposerController({
    clock: time,
    safeUrl,
    saveDraft: (text, entities, revision, unseen) => saves.push({ text, entities, revision, ...(unseen ? { unseen } : {}) }),
    send: (request) => {
      sent.push(request)
      return new Promise<SendOutcome>((resolve, reject) => pending.push({ resolve, reject }))
    },
    ...overrides,
  })
  const settle = async (outcome: SendOutcome) => {
    pending.shift()!.resolve(outcome)
    await Promise.resolve()
    await Promise.resolve()
  }
  return { time, saves, sent, pending, controller, settle }
}

const key = (k: string, mods: Partial<KeyInput> = {}): KeyInput => ({
  key: k,
  shiftKey: false,
  altKey: false,
  ctrlKey: false,
  metaKey: false,
  ...mods,
})

describe("draft persistence", () => {
  it("saves once after the debounce, with the latest revision", () => {
    const { time, saves, controller } = setup()
    controller.insertText("h")
    time.advance(200)
    controller.insertText("i")
    time.advance(299)
    expect(saves).toEqual([])
    time.advance(1)
    expect(saves).toEqual([{ text: "hi", entities: [], revision: controller.doc.peek().revision }])
    time.advance(1000)
    expect(saves).toHaveLength(1)
  })

  it("flushes a pending draft immediately and only once", () => {
    const { time, saves, controller } = setup()
    controller.insertText("x")
    expect(controller.hasPendingDraft()).toBe(true)
    controller.flushDraft()
    expect(saves.map((s) => s.text)).toEqual(["x"])
    expect(controller.hasPendingDraft()).toBe(false)
    time.advance(1000)
    controller.flushDraft()
    expect(saves).toHaveLength(1)
  })

  it("does not save a selection change, the initial draft or a restored draft", () => {
    const { time, saves, controller } = setup({ initial: { text: "draft", revision: 7 } })
    expect(controller.doc.peek().revision).toBe(7)
    controller.setSelection(collapsed(0))
    controller.setDraft({ text: "other chat", revision: 3 })
    time.advance(1000)
    controller.flushDraft()
    expect(saves).toEqual([])
  })

  it("saves formatting changes with their entities", () => {
    const { time, saves, controller } = setup({ initial: { text: "word", revision: 1 } })
    controller.setSelection({ anchor: 0, focus: 4 })
    controller.toggleMark("bold")
    time.advance(300)
    expect(saves[0]?.entities).toEqual([{ type: "bold", offset: 0, length: 4 }])
  })

  it("takes a stored draft that arrives while it is empty, without saving it back", () => {
    const { time, saves, controller } = setup()
    controller.followStored(null)
    controller.followStored({ text: "stored", entities: [{ type: "bold", offset: 0, length: 6 }], revision: 7 })
    expect(controller.doc.peek()).toMatchObject({ text: "stored", revision: 7 })
    expect(controller.doc.peek().entities).toEqual([{ type: "bold", offset: 0, length: 6 }])
    time.advance(1000)
    expect(saves).toEqual([])
  })

  it("keeps typed text over a stored draft that arrives after it, and saves over that draft", () => {
    const { time, saves, controller } = setup()
    controller.insertText("typed first")
    controller.followStored({ text: "stored", revision: 40 })
    expect(controller.doc.peek()).toMatchObject({ text: "typed first", revision: 41 })
    time.advance(300)
    expect(saves).toEqual([{ text: "typed first", entities: [], revision: 41 }])
    // An older row arriving late moves nothing.
    controller.followStored({ text: "stored", revision: 40 })
    expect(controller.doc.peek().revision).toBe(41)
  })

  describe("before the store has answered", () => {
    const starting = (initial?: { text: string; revision: number }) => setup({ storedKnown: false, ...(initial ? { initial } : {}) })

    it("joins what was typed to a stored draft it had not seen, and saves both", () => {
      const { time, saves, controller } = starting()
      controller.insertText("typed first")
      time.advance(1000)
      // A save now could replace the draft nobody has seen here.
      expect(saves).toEqual([])
      controller.followStored({ text: "stored", entities: [{ type: "bold", offset: 0, length: 6 }], revision: 40 })
      expect(controller.doc.peek()).toMatchObject({
        text: "stored\ntyped first",
        entities: [{ type: "bold", offset: 0, length: 6 }],
        selection: collapsed("stored\ntyped first".length),
      })
      expect(controller.doc.peek().revision).toBeGreaterThan(40)
      time.advance(300)
      expect(saves.map((save) => save.text)).toEqual(["stored\ntyped first"])
    })

    it("joins the stored draft also when the chat was left and opened again before that", () => {
      // Left twice: which of the two saves the store shows first is not known here.
      for (const left of [1, 2]) {
        const chatText = createChatText()
        const first = setup({ storedKnown: false, chatText, saveDraft: () => new Promise<void>(() => {}) })
        first.controller.insertText("typed")
        first.controller.dispose()
        const second = setup({ storedKnown: false, chatText, saveDraft: () => new Promise<void>(() => {}) })
        second.controller.insertText(" on")
        if (left === 2) second.controller.dispose()
        const last = left === 2 ? setup({ storedKnown: false, chatText }) : second
        // The store has joined the first save to its own draft by then, and not the later one.
        last.controller.followStored({ text: "stored\ntyped", revision: 2 })
        expect(last.controller.doc.peek().text).toBe("stored\ntyped on")
      }
    })

    it("joins a stored draft of a lower revision too: what is counted here started from none", () => {
      const chatText = createChatText()
      const first = setup({ storedKnown: false, chatText, saveDraft: () => new Promise<void>(() => {}) })
      for (const word of ["one", " two", " three"]) first.controller.insertText(word)
      first.controller.dispose()
      const { controller } = setup({ storedKnown: false, chatText })
      controller.insertText(" four")
      controller.followStored({ text: "stored", revision: 1 })
      expect(controller.doc.peek().text).toBe("stored\none two three four")
    })

    it("sends the stored draft with a revision that takes it along, also when a save made before is still to come", async () => {
      const chatText = createChatText()
      const first = setup({ storedKnown: false, chatText, saveDraft: () => new Promise<void>(() => {}) })
      first.controller.insertText("x")
      first.controller.deleteBackward()
      first.controller.dispose()
      const { sent, controller } = setup({ chatText })
      controller.followStored({ text: "stored", revision: 14 })
      expect(controller.doc.peek().text).toBe("stored")
      void controller.send()
      // The core joins the empty save to the stored draft, which makes that one revision newer.
      expect(sent[0]!.revision).toBeGreaterThanOrEqual(15)
    })

    it("keeps typing that continued an older copy of the draft", () => {
      const { time, saves, controller } = starting({ text: "half a", revision: 6 })
      controller.setSelection(collapsed(6))
      controller.insertText(" more")
      controller.followStored({ text: "half a thought", revision: 14 })
      expect(controller.doc.peek().text).toBe("half a thought more")
      time.advance(300)
      expect(saves.map((save) => save.text)).toEqual(["half a thought more"])
      expect(saves[0]!.revision).toBeGreaterThan(14)
    })

    it("keeps an edit inside an older copy of the draft over the stored one", () => {
      const { time, saves, controller } = starting({ text: "half a", revision: 6 })
      controller.setSelection({ anchor: 0, focus: 4 })
      controller.insertText("whole")
      controller.followStored({ text: "half a thought", revision: 14 })
      time.advance(300)
      expect(saves.map((save) => save.text)).toEqual(["whole a"])
      expect(saves[0]!.revision).toBeGreaterThan(14)
    })

    it("shows the stored draft when nothing was typed, and empties when there is none", () => {
      const newer = starting({ text: "half a", revision: 6 })
      newer.controller.followStored({ text: "half a thought", revision: 14 })
      expect(newer.controller.doc.peek().text).toBe("half a thought")
      const gone = starting({ text: "sent since", revision: 6 })
      gone.controller.followStored(null)
      expect(gone.controller.doc.peek().text).toBe("")
      for (const tab of [newer, gone]) {
        tab.time.advance(1000)
        expect(tab.saves).toEqual([])
      }
    })

    it("saves what was typed once the store says there is no draft, and at once when the page hides", () => {
      const answered = starting()
      answered.controller.insertText("hello")
      answered.controller.followStored(null)
      answered.time.advance(300)
      expect(answered.saves.map((save) => save.text)).toEqual(["hello"])
      const hidden = starting()
      hidden.controller.insertText("hello")
      hidden.controller.flushDraft()
      expect(hidden.saves.map((save) => save.text)).toEqual(["hello"])
      // The page came back: what is typed on top is saved once the first save shows.
      hidden.controller.insertText(" again")
      hidden.controller.followStored({ text: "hello", revision: hidden.saves[0]!.revision })
      hidden.time.advance(300)
      expect(hidden.saves.map((save) => save.text)).toEqual(["hello", "hello again"])
    })

    it("says so on a save made when the chat is left, so it is joined to the stored draft and not dropped for it", () => {
      const empty = starting()
      empty.controller.insertText("hello")
      empty.controller.dispose()
      expect(empty.saves).toMatchObject([{ text: "hello", unseen: { from: "" } }])
      const older = starting({ text: "half a", revision: 6 })
      older.controller.setSelection(collapsed(6))
      older.controller.insertText(" more")
      older.controller.dispose()
      expect(older.saves).toMatchObject([{ text: "half a more", unseen: { from: "half a" } }])
      const known = setup()
      known.controller.insertText("hello")
      known.controller.dispose()
      expect(known.saves[0]).not.toHaveProperty("unseen")
    })

    it("joins once when the page hid and came back before the store answered", () => {
      const { time, saves, controller } = starting()
      controller.insertText("hello")
      controller.flushDraft()
      controller.insertText(" again")
      controller.flushDraft()
      expect(saves.map((save) => save.unseen)).toEqual([{ from: "" }, { from: "", saved: "hello" }])
      // The core joined it to the draft it had.
      controller.followStored({ text: "stored\nhello again", revision: 41 })
      expect(controller.doc.peek().text).toBe("stored\nhello again")
      controller.insertText("!")
      time.advance(300)
      expect(saves.at(-1)).toMatchObject({ text: "stored\nhello again!" })
      expect(saves.at(-1)).not.toHaveProperty("unseen")
    })

    it("shows the stored draft when what was typed was deleted again", () => {
      const { controller } = starting()
      controller.insertText("a")
      controller.deleteBackward()
      controller.followStored({ text: "stored", revision: 40 })
      expect(controller.doc.peek().text).toBe("stored")
    })

    it("shows the stored draft after a message was sent", async () => {
      const { controller, settle } = starting()
      controller.insertText("sent early")
      const sending = controller.send()
      controller.followStored({ text: "stored", revision: 40 })
      expect(controller.doc.peek().text).toBe("stored")
      await settle({ status: "accepted" })
      await sending
      expect(controller.doc.peek().text).toBe("stored")
    })
  })

  it("saves again over an older draft that kept a save from landing", () => {
    const { time, saves, controller } = setup()
    controller.insertText("typed")
    time.advance(300)
    // The core refused that save: it had a draft of a higher revision, which nobody here had seen.
    controller.followStored({ text: "stored", revision: 40 })
    expect(controller.doc.peek().text).toBe("typed")
    time.advance(300)
    expect(saves.at(-1)).toEqual({ text: "typed", entities: [], revision: 41 })
  })

  it("empties when the draft it shows is gone, and not when an older one goes after new typing was saved", () => {
    const { time, controller } = setup()
    controller.followStored({ text: "shared", revision: 3 })
    controller.followStored(null)
    expect(controller.doc.peek().text).toBe("")
    // A row that comes back (the core changed) is shown again.
    controller.followStored({ text: "shared", revision: 3 })
    expect(controller.doc.peek().text).toBe("shared")
    controller.insertText(" and more")
    time.advance(300)
    // The store reports the old row gone before it reports the save.
    controller.followStored(null)
    expect(controller.doc.peek().text).toBe("shared and more")
  })

  it("updates the draft waiting behind an edit", () => {
    const { controller } = setup()
    controller.followStored({ text: "draft", revision: 3 })
    controller.startEdit({ messageId: msg("9") }, { text: "message" })
    controller.followStored({ text: "draft from the other tab", revision: 5 })
    expect(controller.doc.peek().text).toBe("message")
    controller.cancelEdit()
    expect(controller.doc.peek().text).toBe("draft from the other tab")
  })

  it("keeps the draft behind an edit while its save is on its way and the row of an older one goes", () => {
    const { time, controller } = setup({ saveDraft: () => new Promise<void>(() => {}) })
    controller.insertText("a")
    time.advance(300)
    controller.deleteBackward()
    time.advance(300)
    controller.insertText("newer")
    // Saved now, behind the older ones.
    controller.startEdit({ messageId: msg("9") }, { text: "message" })
    controller.followStored({ text: "a", revision: 1 })
    controller.followStored(null)
    controller.cancelEdit()
    controller.followStored(null)
    expect(controller.doc.peek().text).toBe("newer")
  })

  it("saves what is typed after an edit over a draft another tab stored during it", () => {
    const { time, saves, controller } = setup()
    controller.startEdit({ messageId: msg("9") }, { text: "message" })
    controller.followStored({ text: "from the other tab", revision: 40 })
    controller.cancelEdit()
    controller.insertText(", and on")
    time.advance(300)
    expect(saves).toHaveLength(1)
    expect(saves[0]!.revision).toBeGreaterThan(40)
  })

  it("saves the pending draft on dispose", () => {
    const { saves, controller } = setup()
    controller.insertText("bye")
    controller.dispose()
    expect(saves.map((s) => s.text)).toEqual(["bye"])
  })
})

/** Two composers on one chat over one stored draft, as two tabs of the app have it. */
describe("two tabs on one chat", () => {
  const twoTabs = () => {
    const time = manualTime()
    let row: { text: string; revision: number } | null = null
    let writes = 0
    const publish = () => {
      for (const tab of [one, two]) tab.followStored(row)
    }
    const tab = () =>
      createComposerController({
        clock: time,
        safeUrl,
        // The core's rules (`saveDraft` and `consumeDraft` in client/src/host/drafts.ts).
        saveDraft: (text, _entities, revision) => {
          writes++
          if (row && row.revision > revision) return
          row = text.trim() ? { text, revision } : null
          publish()
        },
        send: async (request) => {
          if (row && row.revision <= request.revision) row = null
          publish()
          return { status: "accepted" }
        },
      })
    const one = tab()
    const two = tab()
    publish()
    return { time, one, two, row: () => row, writes: () => writes }
  }

  it("shows the other tab's draft after a message that was sent before any draft of it was saved", async () => {
    const t = twoTabs()
    t.one.insertText("hello")
    await t.one.send()
    // The other tab counts its revisions from the start again: lower than the sent message's.
    t.two.insertText("hi")
    t.time.advance(300)
    expect(t.one.doc.peek().text).toBe("hi")
    t.one.insertText("!")
    t.time.advance(300)
    expect(t.row()?.text).toBe("hi!")
    expect(t.two.doc.peek().text).toBe("hi!")
  })

  it("shows the other tab's draft after text was typed and deleted here", () => {
    for (const pause of [0, 300]) {
      const t = twoTabs()
      for (const char of "abc") t.one.insertText(char)
      t.time.advance(pause)
      t.one.setSelection({ anchor: 0, focus: 3 })
      t.one.deleteBackward()
      t.time.advance(300)
      t.two.insertText("hi")
      t.time.advance(300)
      expect(t.one.doc.peek().text).toBe("hi")
    }
  })

  it("shows what the other tab types, and neither writes when nobody types", () => {
    const t = twoTabs()
    t.one.insertText("Hel")
    t.time.advance(300)
    expect(t.two.doc.peek().text).toBe("Hel")
    t.one.insertText("lo there")
    t.time.advance(300)
    expect(t.two.doc.peek().text).toBe("Hello there")
    expect(t.one.doc.peek().text).toBe("Hello there")
    expect(t.writes()).toBe(2)
    t.time.advance(10_000)
    expect(t.writes()).toBe(2)
  })

  it("settles on the last typing when both type", () => {
    const t = twoTabs()
    t.one.insertText("from one")
    t.time.advance(100)
    t.two.insertText("from two")
    t.time.advance(10_000)
    const settled = t.writes()
    expect(t.row()?.text).toBe("from two")
    expect(t.one.doc.peek().text).toBe("from two")
    expect(t.two.doc.peek().text).toBe("from two")
    t.time.advance(10_000)
    expect(t.writes()).toBe(settled)
  })

  it("empties both when one sends, and leaves no draft behind", async () => {
    const t = twoTabs()
    t.one.insertText("Hello")
    t.time.advance(300)
    await t.one.send()
    expect(t.one.doc.peek().text).toBe("")
    expect(t.two.doc.peek().text).toBe("")
    t.time.advance(10_000)
    expect(t.row()).toBeNull()
  })

  it("keeps what the other tab has not saved yet when one sends", async () => {
    const t = twoTabs()
    t.one.insertText("Hello")
    t.time.advance(300)
    t.two.insertText(" world")
    await t.one.send()
    t.time.advance(10_000)
    expect(t.two.doc.peek().text).toBe("Hello world")
    expect(t.row()?.text).toBe("Hello world")
  })
})

describe("send", () => {
  it("sends trimmed text with entities and the reply, and is empty at once", async () => {
    const { time, saves, sent, controller, settle } = setup()
    controller.setReply({ messageId: msg("5") })
    controller.insertText("  hello  ")
    const revision = controller.doc.peek().revision
    void controller.send()
    expect(sent).toEqual([{ kind: "send", text: "hello", entities: [], revision, replyTo: { messageId: msg("5") } }])
    expect(controller.doc.peek().text).toBe("")
    expect(controller.doc.peek().revision).toBeGreaterThan(revision)
    expect(controller.reply.peek()).toBeNull()
    expect(controller.canUndo.peek()).toBe(false)
    expect(controller.sending.peek()).toBe(false)
    await settle({ status: "accepted" })
    expect(controller.doc.peek().text).toBe("")
    // The pending save of the sent text was cancelled, and clearing saves nothing.
    time.advance(1000)
    controller.flushDraft()
    expect(saves).toEqual([])
  })

  it("a flush while a send is in flight does not save the sent text back as a draft", async () => {
    const { saves, controller, settle } = setup()
    controller.insertText("hello")
    void controller.send()
    // A chat switch, pagehide or visibility change flushes before the send is accepted.
    controller.flushDraft()
    controller.dispose()
    await settle({ status: "accepted" })
    expect(saves).toEqual([])
  })

  it("a send refused after the chat was left is saved as the draft", async () => {
    const { saves, controller, settle } = setup()
    controller.insertText("retry me")
    void controller.send()
    controller.dispose()
    expect(saves).toEqual([])
    await settle({ status: "rejected", reason: "failed" })
    expect(saves.map((s) => s.text)).toEqual(["retry me"])
  })

  it("keeps every refused message of a chat that was left, in order", async () => {
    const { saves, controller, settle } = setup()
    controller.insertText("first")
    void controller.send()
    controller.insertText("second")
    void controller.send()
    controller.insertText("typing")
    controller.dispose()
    await settle({ status: "rejected", reason: "storageFull" })
    await settle({ status: "rejected", reason: "storageFull" })
    expect(saves.at(-1)!.text).toBe("first\nsecond\ntyping")
    const revisions = saves.map((save) => save.revision)
    expect(revisions).toEqual([...new Set(revisions)].sort((a, b) => a - b))
  })

  it("puts a message refused after the chat was left into the composer that shows the chat now", async () => {
    const chatText = createChatText()
    const { saves, controller, settle } = setup({ chatText })
    controller.insertText("unsent")
    void controller.send()
    controller.dispose()
    const next = setup({ chatText })
    next.controller.insertText("typing")
    await settle({ status: "rejected", reason: "storageFull" })
    expect(next.controller.doc.peek().text).toBe("unsent\ntyping")
    expect(next.controller.error.peek()).toBe("storageFull")
    // The composer that has it saves it; an older save from here would only lose to that one.
    expect(saves).toEqual([])
  })

  it("with files, a message refused after the chat was left is saved as the draft", async () => {
    const { saves, controller, settle } = setup({ hasAttachments: signal(true) })
    controller.insertText("caption")
    void controller.send()
    controller.dispose()
    expect(saves).toEqual([])
    await settle({ status: "rejected", reason: "storageFull" })
    expect(saves.map((save) => save.text)).toEqual(["caption"])
  })

  it("puts the text, its formatting and the reply back when the intent is refused, says why, and saves the draft", async () => {
    const { time, saves, controller, settle } = setup()
    controller.setReply({ messageId: msg("5") })
    controller.toggleMark("bold")
    controller.insertText("keep me")
    const before = controller.doc.peek()
    void controller.send()
    await settle({ status: "rejected", reason: "storageFull" })
    expect(controller.doc.peek()).toMatchObject({ text: "keep me", entities: before.entities, selection: before.selection })
    expect(before.entities).toHaveLength(1)
    expect(controller.reply.peek()).toEqual({ messageId: msg("5") })
    expect(controller.error.peek()).toBe("storageFull")
    expect(controller.canSend.peek()).toBe(true)
    time.advance(300)
    expect(saves.map((s) => s.text)).toEqual(["keep me"])
    controller.insertText("!")
    expect(controller.error.peek()).toBeNull()
  })

  it("treats a send that throws as rejected", async () => {
    const { controller, pending } = setup()
    controller.insertText("x")
    void controller.send()
    pending.shift()!.reject(new Error("boom"))
    await Promise.resolve()
    await Promise.resolve()
    expect(controller.doc.peek().text).toBe("x")
    expect(controller.error.peek()).toBe("failed")
  })

  it("takes the next message while the one before it is being committed", async () => {
    const { time, saves, sent, controller, settle } = setup()
    controller.insertText("first")
    void controller.send()
    controller.insertText("second")
    expect(controller.canSend.peek()).toBe(true)
    void controller.send()
    controller.insertText("third")
    expect(sent.map((s) => s.text)).toEqual(["first", "second"])
    expect(sent[1]!.revision).toBeGreaterThan(sent[0]!.revision)
    await settle({ status: "accepted" })
    await settle({ status: "accepted" })
    expect(controller.doc.peek().text).toBe("third")
    time.advance(300)
    expect(saves.map((s) => s.text)).toEqual(["third"])
  })

  it("puts refused messages back in order, before what was typed since, and leaves the caret with the typing", async () => {
    const { controller, settle } = setup()
    controller.insertText("first")
    void controller.send()
    controller.insertText("second")
    void controller.send()
    controller.insertText("typing")
    controller.setSelection(collapsed(3))
    await settle({ status: "rejected", reason: "storageFull" })
    expect(controller.doc.peek().text).toBe("first\ntyping")
    await settle({ status: "rejected", reason: "storageFull" })
    const doc = controller.doc.peek()
    expect(doc.text).toBe("first\nsecond\ntyping")
    expect(doc.text.slice(doc.selection.focus)).toBe("ing")
  })

  it("keeps the marks of refused messages on their words when they come back behind one another", async () => {
    const { controller, settle } = setup()
    for (const word of ["first", "second"]) {
      controller.insertText("a ")
      controller.toggleMark("bold")
      controller.insertText(word)
      controller.toggleMark("bold")
      void controller.send()
    }
    controller.insertText("typing")
    await settle({ status: "rejected", reason: "storageFull" })
    await settle({ status: "rejected", reason: "storageFull" })
    const { text, entities } = controller.doc.peek()
    expect(text).toBe("a first\na second\ntyping")
    expect(entities.map((e) => [e.type, text.slice(e.offset, e.offset + e.length)])).toEqual([
      ["bold", "first"],
      ["bold", "second"],
    ])
  })

  it("does not put a refused message's reply on what was typed since", async () => {
    const { controller, settle } = setup()
    controller.setReply({ messageId: msg("5") })
    controller.insertText("an answer")
    void controller.send()
    controller.insertText("something else")
    await settle({ status: "rejected", reason: "storageFull" })
    expect(controller.doc.peek().text).toBe("an answer\nsomething else")
    expect(controller.reply.peek()).toBeNull()
  })

  describe("with files, while the message is on its way", () => {
    const sending = (text = "caption") => {
      const ctx = setup({ hasAttachments: signal(true) })
      ctx.controller.insertText(text)
      void ctx.controller.send()
      return ctx
    }

    it("a word typed and taken back does not keep the sent text to be sent again", async () => {
      const { time, controller, settle } = sending()
      time.advance(10_000)
      controller.insertText(" more")
      controller.undo()
      expect(controller.doc.peek().text).toBe("caption")
      await settle({ status: "accepted" })
      expect(controller.doc.peek().text).toBe("")
    })

    it("what was typed after it is the draft without it, also when the chat was left", async () => {
      const { saves, controller, settle } = sending()
      controller.insertText(" and more")
      controller.dispose()
      expect(saves.map((save) => save.text)).toEqual(["caption and more"])
      await settle({ status: "accepted" })
      expect(saves.at(-1)!.text).toBe("and more")
      expect(saves.at(-1)!.revision).toBeGreaterThan(saves[0]!.revision)
    })

    it("moving the caret and leaving the chat does not save a refused text twice over", async () => {
      const { saves, controller, settle } = sending()
      controller.setSelection(collapsed(2))
      controller.dispose()
      await settle({ status: "rejected", reason: "storageFull" })
      expect(saves.map((save) => save.text)).toEqual(["caption"])
    })

    it("an edit started meanwhile gives way to an empty composer once it was sent, and to the text when it was refused", async () => {
      for (const [outcome, text] of [
        [{ status: "accepted" }, ""],
        [{ status: "rejected", reason: "storageFull" }, "caption"],
      ] as const) {
        const { controller, settle, saves } = sending()
        controller.startEdit({ messageId: msg("9") }, { text: "message" })
        await settle(outcome)
        expect(controller.doc.peek().text).toBe("message")
        // Edits save nothing, so the refused text is saved as it comes back.
        expect(saves.at(-1)?.text ?? "").toBe(text)
        controller.cancelEdit()
        expect(controller.doc.peek().text).toBe(text)
      }
    })

    it("an edit started meanwhile, and the chat left, still saves a refused text", async () => {
      for (const cancelled of [false, true]) {
        const { controller, settle, saves } = sending()
        controller.startEdit({ messageId: msg("9") }, { text: "message" })
        if (cancelled) controller.cancelEdit()
        controller.dispose()
        await settle({ status: "rejected", reason: "storageFull" })
        expect(saves.at(-1)?.text).toBe("caption")
      }
    })
  })

  it("with files, saves the text as the draft again when the send is refused", async () => {
    const { time, saves, controller, settle } = setup({ hasAttachments: signal(true) })
    controller.insertText("caption")
    void controller.send()
    time.advance(1_000)
    expect(saves).toEqual([])
    await settle({ status: "rejected", reason: "storageFull" })
    time.advance(1_000)
    expect(saves.map((save) => save.text)).toEqual(["caption"])
  })

  it("puts a refused message with the draft behind an edit, not into the edit", async () => {
    const { saves, controller, settle } = setup()
    controller.insertText("unsent")
    void controller.send()
    controller.startEdit({ messageId: msg("9") }, { text: "message" })
    await settle({ status: "rejected", reason: "storageFull" })
    expect(controller.doc.peek().text).toBe("message")
    expect(saves.map((s) => s.text)).toEqual(["unsent"])
    controller.cancelEdit()
    expect(controller.doc.peek().text).toBe("unsent")
  })

  it("with files, keeps the text until the core has the message, and only what was typed after it", async () => {
    const { time, saves, sent, controller, settle } = setup({ hasAttachments: signal(true) })
    controller.setReply({ messageId: msg("5") })
    controller.insertText("first")
    void controller.send()
    expect(controller.doc.peek().text).toBe("first")
    expect(controller.canSend.peek()).toBe(false)
    controller.insertText(" more")
    await settle({ status: "accepted" })
    // The sent text is gone, so Return does not send it twice.
    expect(controller.doc.peek().text).toBe("more")
    expect(controller.reply.peek()).toBeNull()
    time.advance(300)
    expect(saves.map((s) => s.text)).toEqual(["more"])
    void controller.send()
    expect(sent.map((s) => s.text)).toEqual(["first", "more"])
    await settle({ status: "accepted" })
  })

  it("with files, does not keep the text for a message refused before it that came back in front", async () => {
    const files = signal(false)
    const { controller, settle } = setup({ hasAttachments: files })
    controller.insertText("first")
    void controller.send()
    files.set(true)
    controller.insertText("caption")
    void controller.send()
    await settle({ status: "rejected", reason: "storageFull" })
    expect(controller.doc.peek().text).toBe("first\ncaption")
    files.set(false)
    await settle({ status: "accepted" })
    expect(controller.doc.peek().text).toBe("first")
  })

  it("with files, keeps everything when the sent text itself changed while the intent was committed", async () => {
    const { time, saves, controller, settle } = setup({ hasAttachments: signal(true) })
    controller.insertText("first")
    void controller.send()
    controller.selectAll()
    controller.insertText("other")
    await settle({ status: "accepted" })
    expect(controller.doc.peek().text).toBe("other")
    time.advance(300)
    expect(saves.map((s) => s.text)).toEqual(["other"])
  })

  it("does not send the same text twice, or send whitespace", async () => {
    const { sent, controller, settle } = setup()
    controller.insertText(" \n ")
    expect(controller.canSend.peek()).toBe(false)
    expect(await controller.send()).toBe(false)
    controller.insertText("a")
    void controller.send()
    void controller.send()
    expect(sent).toHaveLength(1)
    await settle({ status: "accepted" })
  })

  it("lets attachments make a message sendable", () => {
    const hasAttachments = signal(false)
    const { controller } = setup({ hasAttachments })
    expect(controller.canSend.peek()).toBe(false)
    hasAttachments.set(true)
    expect(controller.canSend.peek()).toBe(true)
  })
})

describe("edit", () => {
  it("edits a message, skips draft saves meanwhile, then restores the draft", async () => {
    const { time, saves, sent, controller, settle } = setup()
    controller.insertText("my draft")
    controller.startEdit({ messageId: msg("9") }, { text: "old text", entities: [{ type: "bold", offset: 0, length: 3 }] })
    expect(saves.map((s) => s.text)).toEqual(["my draft"])
    expect(controller.editing.peek()).toEqual({ messageId: msg("9") })
    controller.insertText(" edited")
    time.advance(1000)
    expect(saves).toHaveLength(1)
    void controller.send()
    expect(sent[0]).toMatchObject({ kind: "edit", text: "old text edited", edit: { messageId: msg("9") } })
    expect(sent[0]?.entities).toEqual([{ type: "bold", offset: 0, length: 3 }])
    await settle({ status: "accepted" })
    expect(controller.editing.peek()).toBeNull()
    expect(controller.doc.peek().text).toBe("my draft")
    time.advance(1000)
    expect(saves).toHaveLength(1)
  })

  it("cancels an edit with Escape and keeps the text of a rejected edit", async () => {
    const { controller, settle } = setup()
    controller.insertText("draft")
    controller.startEdit({ messageId: msg("1") }, { text: "message" })
    expect(controller.handleKeyDown(key("Escape"))).toBe(true)
    expect(controller.doc.peek().text).toBe("draft")
    controller.startEdit({ messageId: msg("1") }, { text: "message" })
    void controller.send()
    await settle({ status: "rejected" })
    expect(controller.doc.peek().text).toBe("message")
    expect(controller.editing.peek()).not.toBeNull()
  })

  it("is over with Return: what is typed before the answer is the next message", async () => {
    const { sent, controller, settle } = setup()
    controller.startEdit({ messageId: msg("1") }, { text: "old" })
    controller.insertText(" new")
    void controller.send()
    expect(controller.editing.peek()).toBeNull()
    controller.insertText("next message")
    await settle({ status: "accepted" })
    expect(controller.doc.peek().text).toBe("next message")
    void controller.send()
    expect(sent.map((request) => [request.kind, request.text])).toEqual([["edit", "old new"], ["send", "next message"]])
    await settle({ status: "accepted" })
  })

  it("opens again when it is refused, with what was typed since waiting behind it", async () => {
    const { controller, settle } = setup()
    controller.startEdit({ messageId: msg("1") }, { text: "old", entities: [{ type: "bold", offset: 0, length: 3 }] })
    controller.insertText(" new")
    void controller.send()
    controller.insertText("next message")
    await settle({ status: "rejected", reason: "offline" })
    expect(controller.editing.peek()).toEqual({ messageId: msg("1") })
    expect(controller.doc.peek()).toMatchObject({ text: "old new", entities: [{ type: "bold", offset: 0, length: 3 }] })
    expect(controller.error.peek()).toBe("offline")
    controller.cancelEdit()
    expect(controller.doc.peek().text).toBe("next message")
  })

  it("keeps the text of a refused edit with the draft when another message is being edited by then", async () => {
    const { controller, settle } = setup()
    controller.startEdit({ messageId: msg("1") }, { text: "first" })
    controller.insertText(" changed")
    void controller.send()
    controller.startEdit({ messageId: msg("2") }, { text: "second" })
    await settle({ status: "rejected" })
    expect(controller.editing.peek()).toEqual({ messageId: msg("2") })
    expect(controller.doc.peek().text).toBe("second")
    controller.cancelEdit()
    expect(controller.doc.peek().text).toBe("first changed")
  })
})

describe("keys", () => {
  it("sends with Enter, or with Mod+Enter when that is the preference", () => {
    const sendKey = signal<"enter" | "modEnter">("enter")
    const { sent, controller } = setup({ sendKey, platform: "mac" })
    controller.insertText("a")
    expect(controller.handleKeyDown(key("Enter", { shiftKey: true }))).toBe(true)
    expect(controller.doc.peek().text).toBe("a\n")
    sendKey.set("modEnter")
    controller.handleKeyDown(key("Enter"))
    expect(controller.doc.peek().text).toBe("a\n\n")
    expect(sent).toHaveLength(0)
    controller.handleKeyDown(key("Enter", { metaKey: true }))
    expect(sent).toHaveLength(1)
  })

  it("leaves keys alone during composition", () => {
    const { sent, controller } = setup()
    controller.insertText("a")
    expect(controller.handleKeyDown(key("Enter", { isComposing: true }))).toBe(false)
    expect(sent).toHaveLength(0)
  })

  it("asks to edit the last message on Up in an empty composer only", () => {
    let asked = 0
    const { controller } = setup({ onEditLast: () => (asked++, true) })
    expect(controller.handleKeyDown(key("ArrowUp"))).toBe(true)
    controller.insertText("x")
    expect(controller.handleKeyDown(key("ArrowUp"))).toBe(false)
    expect(asked).toBe(1)
  })

  it("formats, undoes and redoes from the keyboard", () => {
    const { controller } = setup({ platform: "other" })
    controller.insertText("ab")
    controller.handleKeyDown(key("b", { ctrlKey: true }))
    controller.insertText("c")
    expect(controller.doc.peek().entities).toEqual([{ type: "bold", offset: 2, length: 1 }])
    controller.handleKeyDown(key("z", { ctrlKey: true }))
    expect(controller.doc.peek().text).toBe("ab")
    controller.handleKeyDown(key("y", { ctrlKey: true }))
    expect(controller.doc.peek().text).toBe("abc")
  })

  it("routes autocomplete keys to the list, Escape dismisses, unhandled Enter sends", () => {
    const keys: string[] = []
    let handle = true
    const { sent, controller } = setup({
      onAutocompleteKey: (k) => {
        keys.push(k)
        return handle
      },
    })
    controller.insertText("hi @mo")
    expect(controller.autocomplete.peek()?.query).toBe("mo")
    controller.handleKeyDown(key("ArrowDown"))
    controller.handleKeyDown(key("Enter"))
    expect(keys).toEqual(["next", "accept"])
    expect(sent).toHaveLength(0)
    handle = false
    controller.handleKeyDown(key("Escape"))
    expect(controller.autocomplete.peek()).toBeNull()
    controller.insertText("x")
    expect(controller.autocomplete.peek()).toBeNull()
    controller.insertText(" @")
    expect(controller.autocomplete.peek()?.query).toBe("")
    controller.handleKeyDown(key("Enter"))
    expect(sent).toHaveLength(1)
  })
})

describe("autocomplete", () => {
  it("offers a dismissed trigger's list again once it was deleted and typed again", () => {
    const { controller } = setup()
    controller.insertText("hi @m")
    controller.dismissAutocomplete()
    controller.deleteBackward()
    expect(controller.autocomplete.peek()).toBeNull()
    controller.deleteBackward()
    controller.insertText("@")
    expect(controller.autocomplete.peek()?.query).toBe("")
  })

  it("accepts a mention as an atom", () => {
    const { controller } = setup()
    controller.insertText("hey @mo")
    controller.acceptAutocomplete({ kind: "mention", atom: { type: "mention", userId: "7" as UserID }, label: "@Mo" })
    const doc = controller.doc.peek()
    expect(doc.text).toBe("hey @Mo ")
    expect(doc.entities).toEqual([{ type: "mention", offset: 4, length: 3, userId: "7" }])
    expect(controller.autocomplete.peek()).toBeNull()
  })

  it("accepts emoji and commands", () => {
    const { controller } = setup()
    controller.insertText("ok :thu")
    controller.acceptAutocomplete({ kind: "emoji", text: "👍" })
    expect(controller.doc.peek().text).toBe("ok 👍")
    const other = setup().controller
    other.insertText("/ren")
    other.acceptAutocomplete({ kind: "command", text: "rename" })
    expect(other.doc.peek().text).toBe("/rename ")
    expect(other.doc.peek().entities).toEqual([{ type: "botCommand", offset: 0, length: 7 }])
  })
})

describe("DOM read-back", () => {
  it("coalesces typed characters into one undo step and keeps entities", () => {
    const { controller } = setup({ initial: { text: "ab", entities: [{ type: "bold", offset: 0, length: 2 }], revision: 1 } })
    controller.setSelection(collapsed(1))
    controller.applyDomText("aXb", collapsed(2))
    controller.applyDomText("aXYb", collapsed(3))
    expect(controller.doc.peek().entities).toEqual([{ type: "bold", offset: 0, length: 4 }])
    expect(controller.lastChangeFromDom()).toBe(true)
    controller.undo()
    expect(controller.doc.peek().text).toBe("ab")
    expect(controller.doc.peek().selection).toEqual(collapsed(1))
  })

  it("uses the caret to place an ambiguous insertion", () => {
    const { controller } = setup({ initial: { text: "aa", entities: [{ type: "italic", offset: 1, length: 1 }], revision: 1 } })
    controller.setSelection(collapsed(1))
    controller.applyDomText("aaa", collapsed(2))
    // Typed at offset 1, the leading edge of the italic: not italic.
    expect(controller.doc.peek().entities).toEqual([{ type: "italic", offset: 2, length: 1 }])
  })

  it("applies the bold shortcut as its own step", () => {
    const { controller } = setup({ initial: { text: "**hi*", revision: 1 } })
    controller.applyDomText("**hi**", collapsed(6))
    expect(controller.doc.peek().text).toBe("hi")
    expect(controller.lastChangeFromDom()).toBe(false)
    controller.undo()
    expect(controller.doc.peek().text).toBe("**hi**")
  })
})

describe("paste and links", () => {
  it("links the selected words to an address pasted over them, as one step", () => {
    const { controller } = setup({ initial: { text: "see docs now", revision: 1 } })
    controller.setSelection({ anchor: 4, focus: 8 })
    // As a browser's address bar gives it, rich text and all.
    controller.paste({ text: " https://example.com/a\n", html: '<a href="https://example.com/a">x</a>' })
    expect(controller.doc.peek().text).toBe("see docs now")
    expect(controller.doc.peek().entities).toEqual([{ type: "textUrl", offset: 4, length: 4, url: "https://example.com/a" }])
    expect(controller.doc.peek().selection).toEqual(collapsed(8))
    controller.insertText("!")
    expect(controller.doc.peek().text).toBe("see docs! now")
    controller.undo()
    controller.undo()
    expect(controller.doc.peek()).toMatchObject({ text: "see docs now", entities: [], selection: { anchor: 4, focus: 8 } })
  })

  it("replaces the selection for anything else: plain paste, more than an address, an address over an address, a mention", () => {
    const over = (text: string, pasted: string, options?: { plain: boolean }, entities: ComposerEntity[] = []) => {
      const { controller } = setup({ initial: { text, entities, revision: 1 } })
      controller.selectAll()
      controller.paste({ text: pasted }, options)
      return controller.doc.peek().text
    }
    expect(over("docs", "https://a.example", { plain: true })).toBe("https://a.example")
    expect(over("docs", "see https://a.example")).toBe("see https://a.example")
    expect(over("docs", "javascript:alert(1)")).toBe("javascript:alert(1)")
    expect(over("https://old.example", "https://a.example")).toBe("https://a.example")
    expect(over("@Mo", "https://a.example", undefined, [{ type: "mention", offset: 0, length: 3, userId: "1" as UserID }])).toBe("https://a.example")
  })

  it("pastes sanitized content as one step", () => {
    const { controller } = setup()
    controller.paste({ text: "a\r\nb" })
    expect(controller.doc.peek().text).toBe("a\nb")
    controller.undo()
    expect(controller.doc.peek().text).toBe("")
  })

  it("replaces the selected words with a name that only reads as an address", () => {
    for (const name of ["package.json", "console.log", "1.2.3.4"]) {
      // The app's policy completes a bare domain.
      const { controller } = setup({ safeUrl: (url) => `https://${url}/`, initial: { text: "open config now", revision: 1 } })
      controller.setSelection({ anchor: 5, focus: 11 })
      controller.paste({ text: name })
      expect(controller.doc.peek().text).toBe(`open ${name} now`)
    }
  })

  it("refuses links the policy refuses", () => {
    const { controller } = setup({ initial: { text: "x", revision: 1 } })
    controller.setSelection({ anchor: 0, focus: 1 })
    expect(controller.setLink("javascript:alert(1)")).toBe(false)
    expect(controller.setLink("https://ok.example")).toBe(true)
    expect(controller.doc.peek().entities[0]).toMatchObject({ type: "textUrl", url: "https://ok.example" })
  })

  it("moves dragged text inside the composer", () => {
    const { controller } = setup({ initial: { text: "one two three", revision: 1 } })
    controller.drop({ text: "two " }, 13, { from: 4, to: 8 })
    expect(controller.doc.peek().text).toBe("one threetwo ")
  })
})

describe("paste before the paste module arrives", () => {
  /** A stand-in paste module: HTML becomes bold "X" (the real one needs a DOM). */
  const fakeModule = (text = "X") =>
    ({ sanitizePaste: () => ({ text, entities: [{ type: "bold", offset: 0, length: text.length }] }) }) as unknown as PasteModule

  const lateSetup = (initial = "ab") => {
    const arrivals: ((module: PasteModule) => void)[] = []
    const failures: ((error: unknown) => void)[] = []
    const loads: number[] = []
    const ctx = setup({
      initial: { text: initial, revision: 1 },
      loadPaste: () => {
        loads.push(loads.length)
        return new Promise<PasteModule>((resolve, reject) => {
          arrivals.push(resolve)
          failures.push(reject)
        })
      },
    })
    return { ...ctx, arrivals, failures, loads }
  }

  it("keeps what was typed over the selection the paste was for", async () => {
    const { controller, arrivals } = lateSetup("one two")
    controller.setSelection({ anchor: 4, focus: 7 })
    controller.paste({ text: "X", html: "<b>X</b>" })
    controller.insertText("three")
    arrivals[0]!(fakeModule())
    await controller.latePastes()
    expect(controller.doc.peek().text).toBe("one Xthree")
  })

  it("is plain text at once, and takes its formatting later as the same step to undo", async () => {
    const { controller, arrivals } = lateSetup("ab")
    controller.setSelection(collapsed(1))
    controller.paste({ html: "<ul><li>X</li></ul>", text: "X" })
    expect(controller.doc.peek()).toMatchObject({ text: "aXb", entities: [], selection: collapsed(2) })
    arrivals[0]!(fakeModule("• X"))
    await controller.latePastes()
    expect(controller.doc.peek()).toMatchObject({ text: "a• Xb", entities: [{ type: "bold", offset: 1, length: 3 }], selection: collapsed(4) })
    controller.undo()
    expect(controller.doc.peek().text).toBe("ab")
  })

  it("never lands inside a word, however much was typed and moved since", async () => {
    const { controller, arrivals } = lateSetup("one two")
    controller.setSelection(collapsed(3))
    controller.paste({ html: "<b>X</b>" })
    // Nothing to show yet. Changes on both sides of its place, which one comparison at the end would read as one.
    controller.setSelection(collapsed(0))
    controller.insertText("zero ")
    controller.setSelection(collapsed(12))
    controller.insertText(" three")
    arrivals[0]!(fakeModule())
    await controller.latePastes()
    expect(controller.doc.peek().text).toBe("zero oneX two three")
  })

  it("goes with the message when that is sent first, and formats nothing in the next one", async () => {
    const { controller, arrivals, sent } = lateSetup("")
    controller.paste({ html: "<b>X</b>", text: "X" })
    void controller.send()
    controller.insertText("next X")
    arrivals[0]!(fakeModule())
    await controller.latePastes()
    expect(sent.map((request) => request.text)).toEqual(["X"])
    expect(controller.doc.peek()).toMatchObject({ text: "next X", entities: [] })
  })

  it("leaves plain text that was changed since as it is", async () => {
    const { controller, arrivals } = lateSetup("")
    controller.paste({ html: "<b>pasted</b>", text: "pasted" })
    controller.setSelection(collapsed(5))
    controller.deleteBackward()
    arrivals[0]!(fakeModule("pasted"))
    await controller.latePastes()
    expect(controller.doc.peek()).toMatchObject({ text: "pastd", entities: [] })
  })

  it("without a plain text, still reaches the chat when that was left or the message sent", async () => {
    const chatText = createChatText()
    const arrivals: ((module: PasteModule) => void)[] = []
    const loadPaste = () => new Promise<PasteModule>((resolve) => arrivals.push(resolve))
    const first = setup({ chatText, loadPaste })
    first.controller.insertText("typed")
    first.controller.paste({ html: "<b>X</b>" })
    first.controller.dispose()
    const second = setup({ chatText, loadPaste })
    expect(second.controller.doc.peek().text).toBe("typed")
    arrivals[0]!(fakeModule())
    await first.controller.latePastes()
    expect(second.controller.doc.peek().text).toBe("X\ntyped")
    second.controller.dispose()
    expect(second.saves.at(-1)!.text).toBe("X\ntyped")
  })

  it("pastes plain text and its own payloads at once, without loading the module", () => {
    const { controller, loads } = lateSetup("")
    controller.paste({ text: "plain", html: "<b>plain</b>" }, { plain: true })
    controller.paste({ internal: controller.clipboardPayload({ text: " @Mo", entities: [{ type: "mention", offset: 1, length: 3, userId: "1" as UserID }] }) })
    expect(controller.doc.peek().text).toBe("plain @Mo")
    expect(loads).toEqual([])
  })

  it("never drops or reorders keystrokes typed while it loads", async () => {
    const { controller, arrivals } = lateSetup("ab")
    controller.setSelection(collapsed(1))
    expect(controller.paste({ html: "<b>X</b>" })).toBe(true)
    expect(controller.doc.peek().text).toBe("ab")
    for (const ch of "123") controller.insertText(ch)
    expect(controller.doc.peek().text).toBe("a123b")
    arrivals[0]!(fakeModule())
    await controller.latePastes()
    expect(controller.doc.peek().text).toBe("aX123b")
    expect(controller.doc.peek().entities).toEqual([{ type: "bold", offset: 1, length: 1 }])
    expect(controller.doc.peek().selection).toEqual(collapsed(5))
    // Typing goes on where the caret is; undo removes the paste as one step.
    controller.insertText("4")
    expect(controller.doc.peek().text).toBe("aX1234b")
  })

  it("keeps two pastes in the order they were made, a late one before a quick one after it", async () => {
    const { controller, arrivals } = lateSetup("")
    controller.paste({ html: "<b>X</b>" })
    controller.paste({ text: "Y" })
    expect(controller.doc.peek().text).toBe("Y")
    arrivals[0]!(fakeModule())
    await controller.latePastes()
    expect(controller.doc.peek().text).toBe("XY")
  })

  it("inserts at the place a deletion before it moved", async () => {
    const { controller, arrivals } = lateSetup("hello world")
    controller.setSelection(collapsed(11))
    controller.paste({ html: "<b>X</b>" })
    controller.setSelection(collapsed(5))
    controller.deleteBackward()
    expect(controller.doc.peek().text).toBe("hell world")
    arrivals[0]!(fakeModule("!"))
    await controller.latePastes()
    expect(controller.doc.peek().text).toBe("hell world!")
    expect(controller.doc.peek().selection).toEqual(collapsed(4))
  })

  it("falls back to the plain text when the module cannot load, and changes nothing after dispose", async () => {
    const a = lateSetup("")
    a.controller.paste({ html: "<b>X</b>", text: "plain" })
    a.failures[0]!(new Error("offline"))
    await a.controller.latePastes()
    expect(a.controller.doc.peek().text).toBe("plain")

    const b = lateSetup("")
    b.controller.paste({ html: "<b>X</b>", text: "X" })
    b.controller.dispose()
    b.arrivals[0]!(fakeModule())
    await b.controller.latePastes()
    expect(b.controller.doc.peek()).toMatchObject({ text: "X", entities: [] })
    expect(b.saves.map((save) => save.text)).toEqual(["X"])
  })

  it("drops external HTML late at the drop point", async () => {
    const { controller, arrivals } = lateSetup("ab")
    controller.drop({ html: "<b>X</b>", text: "X" }, 2)
    controller.setSelection(collapsed(0))
    controller.insertText("0")
    arrivals[0]!(fakeModule())
    await controller.latePastes()
    expect(controller.doc.peek().text).toBe("0abX")
  })
})

it("a paste sent with a file before the paste module arrived goes as it was, and nothing of it stays", async () => {
  const time = manualTime()
  const files = signal(true)
  const settled = async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve()
  }
  let arrive = () => {}
  let answer: (outcome: SendOutcome) => void = () => {}
  const sent: string[] = []
  const composer = createComposerController({
    clock: time,
    safeUrl: () => null,
    hasAttachments: files,
    send: (request) => {
      sent.push(request.text)
      return new Promise((resolve) => (answer = resolve))
    },
    loadPaste: () => new Promise((resolve) => (arrive = () => resolve({ sanitizePaste: () => ({ text: "• one\n• two", entities: [] }) } as never))),
  })
  composer.followStored(null)
  composer.paste({ text: "one\ntwo", html: "<ul><li>one<li>two</ul>" })
  void composer.send()
  await settled()
  arrive()
  await settled()
  files.set(false)
  answer({ status: "accepted" })
  await settled()
  expect(sent).toEqual(["one\ntwo"])
  expect(composer.doc.peek().text).toBe("")
})
