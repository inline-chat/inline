import type { ChatID, MessageID } from "@inline/ids"
import { signal } from "@inline/reactive"
import type { PaneId } from "@inline/view"
import { describe, expect, it, vi } from "vitest"
import { UnsavedWork } from "../../app/unsaved-work"
import { createChatComposer } from "./chat-composer"
import type { OpenChat } from "./chat-pane-model"

/** The text processing of a send loads as its own chunk: here, when the test says so. */
const chunk = vi.hoisted(() => {
  let arrive = () => {}
  return { wait: new Promise<void>((resolve) => (arrive = resolve)), arrive: () => arrive() }
})
vi.mock("@inline/composer/outgoing", async (original) => {
  await chunk.wait
  return original()
})

type Outcome = Awaited<ReturnType<OpenChat["send"]>>

/** One chat as its pane opens it, with a send the test settles; `open` shows it again. */
const setup = () => {
  const log: string[] = []
  const settle: ((outcome: Outcome) => void)[] = []
  const unsaved = new UnsavedWork()
  let left: unknown
  const model = {
    draft: signal(undefined),
    draftKnown: signal(true),
    messageRow: () => undefined,
    draftSent: (revision: number) => log.push(`sent ${revision}`),
    keepUnfinishedEdit: (edit: unknown) => void (left = edit),
    takeUnfinishedEdit: () => {
      const edit = left
      left = undefined
      return edit
    },
  }
  const open = () => {
    const chat = {
      chatId: "5" as ChatID,
      model,
      initialDraft: () => undefined,
      saveDraft: (text: string, _entities: unknown, revision: number) => log.push(`draft ${revision} ${text}`),
      send: (request: { text: string }) => {
        log.push(`send ${request.text}`)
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
    })
  }
  const answer = async (outcome: Outcome) => {
    await vi.waitFor(() => expect(settle).not.toHaveLength(0))
    settle.shift()!(outcome)
    for (let i = 0; i < 10; i++) await Promise.resolve()
  }
  return { log, unsaved, open, answer }
}

describe("a chat's composer", () => {
  it("has a message somewhere safe from the key press: as the draft while the code that sends it loads, and as unsaved work", async () => {
    const s = setup()
    const { model } = s.open()
    model.composer.insertText("hello")
    const revision = model.composer.doc.peek().revision
    const sent = model.composer.send()
    expect(model.empty.peek()).toBe(true)
    expect(s.log).toEqual([`draft ${revision} hello`])
    expect(s.unsaved.has()).toBe(true)

    chunk.arrive()
    await s.answer({ status: "accepted" })
    expect(await sent).toBe(true)
    expect(s.log).toEqual([`draft ${revision} hello`, "send hello", `sent ${revision}`])
    expect(s.unsaved.has()).toBe(false)

    // The code is here: the send's own commit is all it takes.
    model.composer.insertText("again")
    void model.composer.send()
    await s.answer({ status: "accepted" })
    expect(s.log.slice(3).map((line) => line.split(" ")[0])).toEqual(["send", "sent"])
  })

  it("gives a message refused after the chat was left to the composer that shows the chat again", async () => {
    chunk.arrive()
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
      chunk.arrive()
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
