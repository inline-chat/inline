import type { DialogRow, Intent, IntentResult, MessageRow, RowKey } from "@inline/core-protocol"
import type { ChatID, MessageID } from "@inline/ids"
import { signal } from "@inline/reactive"
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { LazyChatTranslation } from "./chat-translation-lazy"

const chatId = "71" as ChatID

const message = (id: number, text: string): MessageRow =>
  ({ kind: "message", id: `71:${id}`, chatId, messageId: String(id) as MessageID, fromId: "2", out: false, date: 1, text, state: "sent" }) as MessageRow

const setup = (enabled: boolean) => {
  const persian = message(25, "سلام")
  const key = `message:${persian.id}` as RowKey
  const row = signal<MessageRow | undefined>(persian)
  const dialog = signal<DialogRow | undefined>({ kind: "dialog", chatId, translationEnabled: enabled } as DialogRow)
  const intents: Intent[] = []
  const client = {
    intent: (intent: Intent) => {
      intents.push(intent)
      let result: IntentResult = { tx: "t", status: "confirmed" }
      if (intent.kind === "translateMessages") {
        result = {
          tx: "t",
          status: "confirmed",
          translations: intent.messageIds.map((id) => ({ messageId: id, language: "en", text: `EN ${id}`, entities: [], rev: 0 })),
        }
      }
      return Object.assign(Promise.resolve(result), { tx: result.tx })
    },
    store: { waitFor: async () => undefined },
  }
  const translation = new LazyChatTranslation({
    session: { client, coreResource: signal({ connection: "connected" }) } as never,
    chatId,
    dialog,
    rowKeys: signal<readonly RowKey[]>([key]),
    row: () => row,
    language: () => "en",
    differs: async (text) => /\p{Script=Arabic}/u.test(text),
    delayMs: 10,
  })
  return { translation, persian, dialog, intents }
}

/**
 * The chunk load (real I/O under fake timers), then the pass. Bounded by real
 * time, not by rounds: a loaded runner can take longer than any fixed number of
 * instant rounds to finish the import.
 */
const loadAndPass = async (translation: LazyChatTranslation, persian: MessageRow) => {
  const deadline = performance.now() + 10_000
  while (translation.translationOf(persian) === undefined && performance.now() < deadline) {
    await vi.advanceTimersByTimeAsync(20)
    await new Promise((resolve) => setImmediate(resolve))
  }
}

// Warm the lazily loaded modules so each test measures behavior, not the first transform.
beforeAll(async () => {
  await Promise.all([import("./chat-translation"), import("./translation-language")])
})

afterEach(() => {
  vi.useRealTimers()
})

describe("LazyChatTranslation", () => {
  it("stays unloaded and asks nothing while the chat's translation is off, and still switches it", () => {
    const s = setup(false)
    expect(s.translation.enabled.get()).toBe(false)
    expect(s.translation.version.get()).toBe(0)
    expect(s.translation.translationOf(s.persian)).toBeUndefined()
    void s.translation.setEnabled(true)
    expect(s.intents).toEqual([{ kind: "setDialogTranslation", chatId, enabled: true }])
    s.translation.dispose()
  })

  it("loads when the chat opens with translation on and shows translations as the full model does", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    const s = setup(true)
    expect(s.translation.enabled.get()).toBe(true)
    await loadAndPass(s.translation, s.persian)
    expect(s.translation.translationOf(s.persian)?.text).toBe("EN 25")
    expect(s.translation.version.get()).toBeGreaterThan(0)
    s.translation.dispose()
  })

  it("loads when translation is turned on later, and shows originals again when turned off", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    const s = setup(false)
    s.dialog.set({ kind: "dialog", chatId, translationEnabled: true } as DialogRow)
    await loadAndPass(s.translation, s.persian)
    expect(s.translation.translationOf(s.persian)?.text).toBe("EN 25")
    s.dialog.set({ kind: "dialog", chatId, translationEnabled: false } as DialogRow)
    expect(s.translation.translationOf(s.persian)).toBeUndefined()
    s.translation.dispose()
  })
})
