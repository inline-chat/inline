import { rowKey } from "@inline/core-protocol"
import type { ChatID, MessageID, UserID } from "@inline/ids"
import { effect, signal } from "@inline/reactive"
import type { PaneId } from "@inline/view"
import { DraftSaves, receivedMessageKey } from "@inline/view/features"
import { describe, expect, it, vi } from "vitest"
import { UnsavedWork } from "../../app/unsaved-work"
import { createChatComposer } from "./chat-composer"
import type { OpenChat } from "./chat-pane-model"

/** The recorder's own code is tested beside it (`voice-message.ts`): here, only what the composer hands it. */
const voiceMessages = vi.hoisted(() => [] as { takeReply?: () => string | undefined }[])
vi.mock("./voice-message", () => {
  class Voice {
    readonly recorder = { state: signal("idle"), elapsed: signal(0), level: signal(0) }
    readonly error = signal(null)
    constructor(options: (typeof voiceMessages)[number]) {
      voiceMessages.push(options)
    }
    start() {}
    dispose() {}
  }
  return { newVoiceMessage: (options: (typeof voiceMessages)[number]) => new Voice(options) }
})

type Outcome = Awaited<ReturnType<OpenChat["send"]>>

/** One chat as its pane opens it, with a send the test settles; `open` shows it again. */
const setup = () => {
  const log: string[] = []
  const settle: ((outcome: Outcome) => void)[] = []
  /** Draft saves the core has not made yet; call one to store it. */
  const saves: (() => void)[] = []
  const unsaved = new UnsavedWork()
  let left: unknown
  const drafts = new DraftSaves({} as never)
  const model = {
    draft: signal<{ text: string; revision: number } | undefined>(undefined),
    draftKnown: signal(true),
    messageRow: () => undefined,
    draftSent: (revision: number) => log.push(`sent ${revision}`),
    keepUnfinishedEdit: (edit: unknown) => void (left = edit),
    keepLeftReply: (messageId: MessageID) => void drafts.leftReplies.set("5" as ChatID, messageId),
    takeUnfinishedEdit: () => {
      const edit = left
      left = undefined
      return edit
    },
  }
  const open = (extra: Partial<Parameters<typeof createChatComposer>[0]> = {}) => {
    const chat = {
      chatId: "5" as ChatID,
      model,
      drafts,
      initialDraft: () => model.draft.peek(),
      saveDraft: (text: string, _entities: unknown, revision: number) => {
        log.push(`draft ${revision} ${text}`)
        return new Promise<void>((resolve) => saves.push(() => {
          model.draft.set(text ? { text, revision } : undefined)
          resolve()
        }))
      },
      send: (request: { text: string; silent?: boolean }) => {
        log.push(`send ${request.text}${request.silent ? " (silent)" : ""}`)
        return new Promise<Outcome>((resolve) => settle.push(resolve))
      },
    } as unknown as OpenChat
    return createChatComposer({
      chat,
      paneId: "p" as PaneId,
      safeUrl: (url) => url,
      shell: { registerComposer: () => () => {} },
      unsaved,
      focusTimeline: () => {},
      ...extra,
    })
  }
  const answer = async (outcome: Outcome) => {
    await vi.waitFor(() => expect(settle).not.toHaveLength(0))
    settle.shift()!(outcome)
    for (let i = 0; i < 10; i++) await Promise.resolve()
  }
  return { log, unsaved, drafts, open, answer, saves, stored: model.draft }
}

/** What the composer asks of the chat's attachments, with a file always there. */
const attachments = {
  model: { hasAttachments: signal(true), wrapSend: (send: unknown) => send, add: () => {} },
  session: { errorText: () => undefined, registerWindow: () => () => {} },
} as unknown as NonNullable<Parameters<typeof createChatComposer>[0]["attachments"]>

describe("a chat's composer", () => {
  it("hands a message over with the key press, and counts it as unsaved work until it is answered", async () => {
    const s = setup()
    const { model } = s.open()
    model.composer.insertText("hello")
    const revision = model.composer.doc.peek().revision
    const sent = model.composer.send()
    expect(model.empty.peek()).toBe(true)
    expect(s.log).toEqual(["send hello"])
    expect(s.unsaved.has()).toBe(true)

    await s.answer({ status: "accepted" })
    expect(await sent).toBe(true)
    expect(s.log).toEqual(["send hello", `sent ${revision}`])
    expect(s.unsaved.has()).toBe(false)
  })

  it("gives a message refused after the chat was left to the composer that shows the chat again", async () => {
    const s = setup()
    const first = s.open()
    first.model.composer.setReply({ messageId: "9" as MessageID })
    first.model.composer.insertText("unsent")
    void first.model.composer.send()
    first.dispose()
    const second = s.open()
    await s.answer({ status: "rejected", reason: "storageFull" })
    expect(second.model.composer.doc.peek().text).toBe("unsent")
    expect(second.model.composer.reply.peek()).toEqual({ messageId: "9" })
  })

  describe("in two panes, one of them left or opened while a message is on its way", () => {
    const text = (chat: ReturnType<ReturnType<typeof setup>["open"]>) => chat.model.composer.doc.peek().text
    /** The core makes the saves asked for so far, and those of the next pause in typing. */
    const saved = async (s: ReturnType<typeof setup>) => {
      for (const save of s.saves.splice(0)) save()
      await new Promise((resolve) => setTimeout(resolve, 400))
      for (const save of s.saves.splice(0)) save()
    }
    const caption = async (s: ReturnType<typeof setup>, main: ReturnType<ReturnType<typeof setup>["open"]>) => {
      main.model.composer.insertText("caption")
      await saved(s)
      void main.model.composer.send()
    }

    it("the other pane has only what was typed after the message, or the message again when it is refused", async () => {
      for (const [outcome, left] of [
        [{ status: "accepted" }, " more"],
        [{ status: "rejected", reason: "attachmentNotReady" }, "caption"],
      ] as const) {
        const s = setup()
        const side = s.open({ attachments })
        const main = s.open({ attachments })
        await caption(s, main)
        if (outcome.status === "accepted") main.model.composer.insertText(" more")
        main.dispose()
        await saved(s)
        await s.answer(outcome)
        await saved(s)
        expect(text(side).trim()).toBe(left.trim())
        expect(s.stored.peek()?.text.trim()).toBe(left.trim())
        side.dispose()
      }
    })

    it("a refused text joins what was typed after it, whichever is answered first", async () => {
      for (const savedFirst of [true, false]) {
        const s = setup()
        const side = s.open()
        const main = s.open()
        main.model.composer.insertText("first")
        void main.model.composer.send()
        main.model.composer.insertText("second")
        main.dispose()
        if (savedFirst) for (const save of s.saves.splice(0)) save()
        await s.answer({ status: "rejected", reason: "storageFull" })
        await saved(s)
        expect(text(side)).toBe("first\nsecond")
        expect(s.stored.peek()?.text).toBe("first\nsecond")
        side.dispose()
      }
    })

    it("a pane opened meanwhile gets a refused message back, and typing there does not lose it", async () => {
      const s = setup()
      const main = s.open({ attachments })
      await caption(s, main)
      const side = s.open({ attachments })
      expect(text(side)).toBe("")
      await s.answer({ status: "rejected", reason: "attachmentNotReady" })
      await saved(s)
      expect([text(main), text(side)]).toEqual(["caption", "caption"])
      side.model.composer.insertText("x")
      await saved(s)
      expect(text(main)).toBe(text(side))
      expect(text(side)).toContain("caption")
      expect(s.stored.peek()?.text).toBe(text(side))
      main.dispose()
      side.dispose()
    })
  })

  describe("left and opened again before the core has answered", () => {
    const text = (chat: ReturnType<ReturnType<typeof setup>["open"]>) => chat.model.composer.doc.peek().text

    it("goes on with what was typed, not with the older stored draft, and saves over it", () => {
      const s = setup()
      s.stored.set({ text: "old", revision: 3 })
      const first = s.open()
      expect(text(first)).toBe("old")
      first.model.composer.insertText(" and new")
      first.dispose()
      const second = s.open()
      expect(text(second)).toBe("old and new")
      second.model.composer.insertText(", and more")
      second.dispose()
      expect(s.log).toEqual(["draft 4 old and new", "draft 5 old and new, and more"])
      // Cleared: the stored draft does not come back either.
      const third = s.open()
      third.model.composer.selectAll()
      third.model.composer.deleteSelection()
      third.dispose()
      expect(text(s.open())).toBe("")
    })

    it("does not show a message that is on its way as the draft it was stored as", async () => {
      const s = setup()
      s.stored.set({ text: "hello", revision: 3 })
      const first = s.open()
      void first.model.composer.send()
      first.dispose()
      const second = s.open()
      expect(text(second)).toBe("")
      expect(await second.model.composer.send()).toBe(false)
      second.model.composer.insertText("next")
      s.stored.set(undefined)
      await s.answer({ status: "accepted" })
      expect(text(second)).toBe("next")
      second.dispose()
      expect(s.log.filter((line) => line.startsWith("send"))).toEqual(["send hello"])
      expect(s.log.at(-1)).toMatch(/^draft \d+ next$/)
    })

    it("does not show a message with files either, and brings it back when it is refused", async () => {
      for (const accepted of [true, false]) {
        const s = setup()
        s.stored.set({ text: "look", revision: 3 })
        const first = s.open({ attachments })
        void first.model.composer.send()
        first.model.composer.insertText(" more")
        first.dispose()
        const second = s.open()
        expect(text(second)).toBe("more")
        await s.answer(accepted ? { status: "accepted" } : { status: "rejected", reason: "storageFull" })
        expect(text(second)).toBe(accepted ? "more" : "look\nmore")
        second.dispose()
        expect(s.log.at(-1)).toMatch(accepted ? /^draft \d+ more$/ : /^draft \d+ look\nmore$/)
      }
    })

    it("joins a message refused late to the newest text, not to what the chat had when it was sent", async () => {
      const s = setup()
      const first = s.open()
      first.model.composer.insertText("refused")
      void first.model.composer.send()
      first.dispose()
      const second = s.open()
      second.model.composer.insertText("later")
      second.dispose()
      await s.answer({ status: "rejected", reason: "storageFull" })
      expect(s.log.at(-1)).toMatch(/^draft \d+ refused\nlater$/)
      const revisions = s.log.filter((line) => line.startsWith("draft")).map((line) => Number(line.split(" ")[1]))
      expect(revisions).toEqual([...new Set(revisions)].sort((a, b) => a - b))
      expect(text(s.open())).toBe("refused\nlater")
    })

    it("starts from the stored draft again once everything is answered", async () => {
      const s = setup()
      const first = s.open()
      first.model.composer.insertText("from here")
      first.dispose()
      s.saves.shift()!()
      await Promise.resolve()
      await Promise.resolve()
      // Another tab has the chat meanwhile.
      s.stored.set({ text: "from the other tab", revision: 1 })
      expect(text(s.open())).toBe("from the other tab")
    })
  })

  it("keeps a text the server would refuse for its length, and says so; one at the limit goes", async () => {
    const s = setup()
    const { model } = s.open()
    model.composer.insertText("a".repeat(100_001))
    expect(await model.composer.send()).toBe(false)
    expect(model.composer.doc.peek().text).toHaveLength(100_001)
    expect(model.errorText.peek()).toBe("This message is too long to send. The limit is 100,000 characters. It is still here to shorten.")
    expect(s.log.filter((line) => line.startsWith("send"))).toEqual([])
    model.composer.setSelection({ anchor: 0, focus: 1 })
    model.composer.deleteSelection()
    expect(model.errorText.peek()).toBeNull()
    void model.composer.send()
    await s.answer({ status: "accepted" })
    expect(s.log.filter((line) => line.startsWith("send"))).toHaveLength(1)
  })

  it("says who and what a reply is to, with the message for its picture", () => {
    const photo = { kind: "message", chatId: "5", messageId: "9", fromId: "2", text: "", media: { kind: "photo" } }
    const rows: Record<string, unknown> = {
      [receivedMessageKey("5" as ChatID, "9" as MessageID)]: photo,
      [rowKey("user", "2" as UserID)]: { kind: "user", id: "2", firstName: "Theo" },
    }
    const { model, dispose } = setup().open({ row: (key) => rows[key] as never })
    model.composer.setReply({ messageId: "9" as MessageID })
    expect(model.banner.peek()).toMatchObject({ kind: "reply", preview: { senderName: "Theo", text: "Photo", message: photo } })
    dispose()
  })

  it("has the message it answers for as long as it does, and shows it once it is here", () => {
    const row = signal<unknown>(undefined)
    const kept: string[] = []
    const keepMessage = (id: MessageID) => {
      kept.push(id)
      return () => void kept.splice(kept.indexOf(id), 1)
    }
    const s = setup()
    s.drafts.leftReplies.set("5" as ChatID, "9" as MessageID)
    const { model, dispose } = s.open({
      row: (key) => (key === receivedMessageKey("5" as ChatID, "9" as MessageID) ? row.get() : undefined),
      keepMessage,
    })
    const stop = effect(() => void model.banner.get())
    expect(model.banner.peek()).toMatchObject({ kind: "reply", messageId: "9", preview: null })
    expect(kept).toEqual(["9"])
    row.set({ kind: "message", chatId: "5", messageId: "9", fromId: "2", text: "Ship it?" })
    expect(model.banner.peek()?.preview?.text).toBe("Ship it?")
    // An edit in front of it needs its own.
    model.composer.startEdit({ messageId: "7" as MessageID }, { text: "Old", entities: [] })
    expect(kept).toEqual(["9", "7"])
    model.composer.cancelEdit()
    expect(kept).toEqual(["9"])
    model.composer.setReply(null)
    expect(kept).toEqual([])
    model.composer.setReply({ messageId: "8" as MessageID })
    stop()
    dispose()
    expect(kept).toEqual([])
  })

  describe("a reply left by going to another chat", () => {
    const nine = { messageId: "9" as MessageID }

    it("is there again and goes with the send, and is not brought back once sent or cancelled", async () => {
      const s = setup()
      const first = s.open()
      first.model.composer.setReply(nine)
      first.dispose()
      expect(s.drafts.unsaved).toBe(true)
      const second = s.open()
      expect(second.model.composer.reply.peek()).toEqual(nine)
      expect(s.drafts.unsaved).toBe(false)
      second.model.composer.insertText("an answer")
      void second.model.composer.send()
      second.dispose()
      await s.answer({ status: "accepted" })
      const third = s.open()
      expect(third.model.composer.reply.peek()).toBeNull()

      third.model.composer.setReply(nine)
      third.model.dismissBanner()
      third.dispose()
      expect(s.open().model.composer.reply.peek()).toBeNull()
    })

    it("comes back with a message that was refused after the chat was left", async () => {
      const s = setup()
      const first = s.open()
      first.model.composer.setReply(nine)
      first.model.composer.insertText("unsent")
      void first.model.composer.send()
      first.dispose()
      await s.answer({ status: "rejected", reason: "storageFull" })
      expect(s.open().model.composer.reply.peek()).toEqual(nine)
    })

    it("goes with a message sent with files, which takes it when it is refused and not when it is accepted", async () => {
      for (const [outcome, reply] of [
        [{ status: "accepted" }, null],
        [{ status: "rejected", reason: "storageFull" }, nine],
      ] as const) {
        const s = setup()
        const first = s.open({ attachments })
        first.model.composer.setReply(nine)
        first.model.composer.insertText("look")
        void first.model.composer.send()
        first.dispose()
        await s.answer(outcome as Outcome)
        expect(s.open().model.composer.reply.peek()).toEqual(reply)
      }
    })

    it("goes with a voice message, and is not there for the next message", () => {
      const { model } = setup().open({ voice: {} as never })
      model.composer.setReply(nine)
      expect(voiceMessages.at(-1)!.takeReply!()).toBe("9")
      expect(model.composer.reply.peek()).toBeNull()
      expect(voiceMessages.at(-1)!.takeReply!()).toBeUndefined()
    })

    it("waits behind an unfinished edit", () => {
      const s = setup()
      const first = s.open()
      first.model.composer.startEdit({ messageId: "4" as MessageID }, { text: "old words" })
      first.model.composer.setReply(nine)
      first.dispose()
      const { model } = s.open()
      expect(model.banner.peek()).toMatchObject({ kind: "edit", messageId: "4" })
      model.composer.cancelEdit()
      expect(model.banner.peek()).toMatchObject({ kind: "reply", messageId: "9" })
    })

    it("with the chat in two panes, outlives the other pane, until that one sends", async () => {
      const s = setup()
      const other = s.open()
      const left = s.open()
      left.model.composer.setReply(nine)
      left.dispose()
      expect(other.model.composer.reply.peek()).toBeNull()
      const back = s.open()
      expect(back.model.composer.reply.peek()).toEqual(nine)
      back.dispose()
      other.model.composer.insertText("sent from here")
      void other.model.composer.send()
      await s.answer({ status: "accepted" })
      expect(s.open().model.composer.reply.peek()).toBeNull()
    })
  })

  it("keeps an unfinished edit of a chat that was left while a message with files is on its way", () => {
    const s = setup()
    const first = s.open({ attachments })
    first.model.composer.insertText("look")
    void first.model.composer.send()
    first.model.composer.startEdit({ messageId: "4" as MessageID }, { text: "old words" })
    first.model.composer.insertText(" and new ones")
    first.dispose()
    const { composer } = s.open().model
    expect(composer.editing.peek()).toEqual({ messageId: "4" })
    expect(composer.doc.peek().text).toBe("old words and new ones")
  })

  it("sends silently while Send as Silent is on, and edits as ever", async () => {
    const s = setup()
    const { model } = s.open()
    const send = async (text: string) => {
      model.composer.insertText(text)
      void model.composer.send()
      await s.answer({ status: "accepted" })
    }
    model.silent!.set(true)
    await send("one")
    model.composer.startEdit({ messageId: "9" as MessageID }, { text: "" })
    await send("two")
    model.silent!.set(false)
    await send("three")
    expect(s.log.filter((line) => line.startsWith("send"))).toEqual(["send one (silent)", "send two", "send three"])
  })

  it("tells what a send and an edit mention, and what the edited message had before", async () => {
    const s = setup()
    const before = [{ type: "mention", offset: 0, length: 4, userId: "2" }]
    const told: unknown[] = []
    const { model } = s.open({
      onAccepted: ({ text, entities, before }) => void told.push([text.trim(), entities?.map((entity) => entity.type), before]),
      row: (key) => (key === receivedMessageKey("5" as ChatID, "9" as MessageID) ? { messageId: "9", entities: before } : undefined),
    })
    model.composer.insertAtom({ type: "groupMention", groupId: "4" }, "@Design")
    void model.composer.send()
    await s.answer({ status: "accepted" })
    model.composer.startEdit({ messageId: "9" as MessageID }, { text: "" })
    model.composer.insertAtom({ type: "groupMention", groupId: "4" }, "@Design")
    void model.composer.send()
    await s.answer({ status: "accepted" })
    model.composer.startEdit({ messageId: "9" as MessageID }, { text: "" })
    model.composer.insertText("refused")
    void model.composer.send()
    await s.answer({ status: "rejected", reason: "offline" } as never)
    expect(told).toEqual([
      ["@Design", ["groupMention"], undefined],
      ["@Design", ["groupMention"], before],
    ])
  })

  it("counts text in the field as unsaved work, until it is gone or the chat was left", () => {
    const s = setup()
    const { model, dispose } = s.open()
    expect(s.unsaved.has()).toBe(false)
    model.composer.insertText("half a thought")
    expect(s.unsaved.has()).toBe(true)
    model.composer.undo()
    expect(s.unsaved.has()).toBe(false)
    model.composer.insertText("another")
    dispose()
    expect(s.unsaved.has()).toBe(false)
  })

  it("keeps Send as Silent for the chat, in every composer that shows it", () => {
    const s = setup()
    const first = s.open()
    const beside = s.open()
    first.model.silent!.set(true)
    expect(beside.model.silent!.value.peek()).toBe(true)
    first.dispose()
    beside.dispose()
    expect(s.open().model.silent!.value.peek()).toBe(true)
    expect(s.drafts.silent("6" as ChatID).peek()).toBe(false)
    // Losing it is not losing work: it does not hold an update back.
    expect(s.drafts.unsaved).toBe(false)
  })

  describe("an edit left unfinished by going to another chat", () => {
    const edit = (composer: ReturnType<ReturnType<typeof setup>["open"]>["model"]["composer"], more: string) => {
      composer.startEdit({ messageId: "9" as MessageID }, { text: "first words" })
      composer.setSelection({ anchor: 11, focus: 11 })
      composer.insertText(more)
    }

    it("is there again, over the draft it covered, and is not brought back once cancelled", () => {
      const s = setup()
      const first = s.open()
      first.model.composer.insertText("my draft")
      edit(first.model.composer, ", and more")
      first.dispose()
      const second = s.open()
      expect(second.model.composer.editing.peek()).toEqual({ messageId: "9" })
      expect(second.model.composer.doc.peek().text).toBe("first words, and more")
      // Never saved as the chat's draft.
      expect(s.log.filter((line) => line.includes("and more"))).toEqual([])
      second.model.composer.cancelEdit()
      second.dispose()
      expect(s.open().model.composer.editing.peek()).toBeNull()
    })

    it("is not there again when it was on its way, unless it was refused", async () => {
      const s = setup()
      const sendAndLeave = () => {
        const composer = s.open()
        if (!composer.model.composer.editing.peek()) edit(composer.model.composer, " now")
        void composer.model.composer.send()
        composer.dispose()
      }
      sendAndLeave()
      await s.answer({ status: "accepted" })
      const after = s.open()
      expect(after.model.composer.editing.peek()).toBeNull()
      after.dispose()

      sendAndLeave()
      await s.answer({ status: "rejected", reason: "storageFull" })
      const refused = s.open().model.composer
      expect(refused.editing.peek()).toEqual({ messageId: "9" })
      expect(refused.doc.peek().text).toBe("first words now")
    })
  })
})
