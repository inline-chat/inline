import type { DialogRow, Intent, IntentResult, MessageRow, RowKey } from "@inline/core-protocol"
import type { ChatID, MessageID } from "@inline/ids"
import { signal } from "@inline/reactive"
import { afterEach, describe, expect, it, vi } from "vitest"
import { ChatTranslation } from "./chat-translation"

const chatId = "71" as ChatID

const message = (id: number, text: string, extra: Partial<MessageRow> = {}): MessageRow =>
  ({ kind: "message", id: `71:${id}`, chatId, messageId: String(id) as MessageID, fromId: "2", out: false, date: 1, text, state: "sent", ...extra }) as MessageRow

const setup = (options: { answer?: (ids: MessageID[]) => string[] } = {}) => {
  const rows = new Map<RowKey, ReturnType<typeof signal<MessageRow | undefined>>>()
  const keys = signal<readonly RowKey[]>([])
  const put = (row: MessageRow) => {
    const key = `message:${row.id}` as RowKey
    const existing = rows.get(key)
    if (existing) existing.set(row)
    else rows.set(key, signal<MessageRow | undefined>(row))
    if (!keys.peek().includes(key)) keys.set([...keys.peek(), key])
  }
  const dialog = signal<DialogRow | undefined>({ kind: "dialog", chatId, translationEnabled: true } as DialogRow)
  const requests: MessageID[][] = []
  const client = {
    intent: (intent: Intent) => {
      let result: IntentResult = { tx: "t", status: "confirmed" }
      if (intent.kind === "translateMessages") {
        requests.push(intent.messageIds)
        const ids = options.answer ? options.answer(intent.messageIds) : intent.messageIds
        result = { tx: "t", status: "confirmed", translations: ids.map((id) => ({ messageId: id as MessageID, language: "en", text: `EN ${id}`, entities: [], rev: 0 })) }
      }
      return Object.assign(Promise.resolve(result), { tx: result.tx })
    },
    store: { waitFor: async () => undefined },
  }
  const translation = new ChatTranslation({
    session: { client, coreResource: signal({ connection: "connected" }) } as never,
    chatId,
    dialog,
    rowKeys: keys,
    row: (key) => rows.get(key) ?? signal<MessageRow | undefined>(undefined),
    language: () => "en",
    // Anything with Arabic script is another language.
    differs: async (text) => /\p{Script=Arabic}/u.test(text),
    delayMs: 10,
  })
  return { translation, put, dialog, requests, rows }
}

const pass = async () => {
  await vi.advanceTimersByTimeAsync(20)
  await vi.advanceTimersByTimeAsync(0)
}

afterEach(() => {
  vi.useRealTimers()
})

describe("ChatTranslation", () => {
  it("translates loaded messages in another language and shows the translation for that edit", async () => {
    vi.useFakeTimers()
    const s = setup()
    const persian = message(25, "سلام")
    s.put(persian)
    s.put(message(26, "Hello"))
    await pass()
    expect(s.requests).toEqual([["25"]])
    expect(s.translation.translationOf(persian)?.text).toBe("EN 25")
    // An edit asks again; the old translation no longer shows.
    const edited = message(25, "سلام دوباره", { editDate: 5 })
    s.put(edited)
    expect(s.translation.translationOf(edited)).toBeUndefined()
    await pass()
    expect(s.requests).toEqual([["25"], ["25"]])
    expect(s.translation.translationOf(edited)?.text).toBe("EN 25")
    s.translation.dispose()
  })

  it("translates an own message once it is sent, and asks again for messages the server left out", async () => {
    vi.useFakeTimers()
    let first = true
    const s = setup({
      answer: (ids) => {
        if (!first) return ids
        first = false
        return ids.slice(0, 1)
      },
    })
    s.put(message(30, "سلام", { state: "sending" }))
    s.put(message(31, "خوبی"))
    await pass()
    expect(s.requests).toEqual([["31"]])
    // The send lands: its row changes, not the list.
    s.put(message(30, "سلام"))
    await pass()
    expect(s.requests.at(-1)).toEqual(["30"])
    s.translation.dispose()
  })

  it("shows originals again when turned off", async () => {
    vi.useFakeTimers()
    const s = setup()
    const persian = message(40, "سلام")
    s.put(persian)
    await pass()
    expect(s.translation.translationOf(persian)).toBeDefined()
    s.dialog.set({ kind: "dialog", chatId, translationEnabled: false } as DialogRow)
    expect(s.translation.translationOf(persian)).toBeUndefined()
    s.translation.dispose()
  })
})
