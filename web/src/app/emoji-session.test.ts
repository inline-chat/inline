import type { Trigger } from "@inline/composer"
import type { UserID } from "@inline/ids"
import { describe, expect, it, vi } from "vitest"
import { USAGE_KEYS } from "../features/emoji"
import { createSessionEmoji } from "./emoji-session"
import { accountEmojiStore, emojiStoragePrefix, eraseAccountEmoji } from "./emoji-storage"
import { memoryStorage } from "./test-fixtures"

const ada = "7" as UserID
const alan = "8" as UserID

const emojiTrigger = (query: string): Trigger => ({ kind: "emoji", query, range: { from: 0, to: query.length + 1 } })

describe("emoji for an account", () => {
  it("answers the composer's `:` with nothing at first, starts loading, and fills in when the table arrives", async () => {
    const emoji = createSessionEmoji(ada, memoryStorage())
    expect(emoji.suggest(emojiTrigger("thumbsup"))).toEqual([])
    await vi.waitFor(() => expect(emoji.services.loader.engine.peek()).toBeDefined())
    const rows = emoji.suggest(emojiTrigger("thumbsup"))
    expect(rows[0]).toMatchObject({ title: ":thumbsup:", item: { kind: "emoji", text: "👍" } })
    // Other triggers are not emoji's.
    expect(emoji.suggest({ kind: "mention", query: "a", range: { from: 0, to: 2 } })).toEqual([])
  })

  it("keeps recents and the skin tone per account under its own prefix, and sign-out erases only that account's", () => {
    const storage = memoryStorage()
    const asStorage = {
      get length() {
        return storage.values.size
      },
      key: (index: number) => [...storage.values.keys()][index] ?? null,
      removeItem: (key: string) => storage.removeItem(key),
    }
    const { usage } = createSessionEmoji(ada, storage).services
    usage.record("🎉")
    usage.setSkinTone("medium")
    accountEmojiStore(storage, alan).set(USAGE_KEYS.skinTone, "dark")
    storage.setItem("inline:workspace:7", "{}")
    const adaKeys = [...storage.values.keys()].filter((key) => key.startsWith(emojiStoragePrefix(ada)))
    expect(adaKeys).toEqual(
      expect.arrayContaining([`${emojiStoragePrefix(ada)}${USAGE_KEYS.frecency}`, `${emojiStoragePrefix(ada)}${USAGE_KEYS.skinTone}`]),
    )
    // Nothing under the Mac's bare keys: usage never leaks between accounts on this browser.
    expect(storage.getItem(USAGE_KEYS.frecency)).toBeNull()

    eraseAccountEmoji(asStorage, ada)
    expect([...storage.values.keys()].filter((key) => key.startsWith(emojiStoragePrefix(ada)))).toEqual([])
    expect(accountEmojiStore(storage, alan).get(USAGE_KEYS.skinTone)).toBe("dark")
    expect(storage.getItem("inline:workspace:7")).toBe("{}")
  })
})
