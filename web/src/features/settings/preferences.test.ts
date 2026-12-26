import { effect } from "@inline/reactive"
import { describe, expect, it } from "vitest"
import { DEFAULT_PREFERENCES, parsePreferences, PREFERENCES_STORAGE_KEY, PreferencesStore } from "./preferences"

const memory = (stored?: string) => {
  const entries = new Map(stored === undefined ? [] : [[PREFERENCES_STORAGE_KEY, stored]])
  return {
    entries,
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => void entries.set(key, value),
  }
}

describe("parsePreferences", () => {
  it("returns the defaults for nothing, garbage and wrong shapes", () => {
    for (const stored of [undefined, null, "", "not json", "[]", "42", "null", '"text"']) {
      expect(parsePreferences(stored)).toEqual(DEFAULT_PREFERENCES)
    }
  })

  it("keeps valid fields and defaults invalid ones", () => {
    const stored = JSON.stringify({ version: 1, sendKey: "modEnter", spellCheck: "yes", appBadge: false, notificationSounds: 0 })
    expect(parsePreferences(stored)).toEqual({ ...DEFAULT_PREFERENCES, sendKey: "modEnter", appBadge: false })
  })
})

describe("PreferencesStore", () => {
  it("has what was chosen before the first frame", () => {
    const stored = { version: 1, sendKey: "modEnter", spellCheck: false, replyThreadsInSidePane: true, notificationSounds: false, appBadge: false }
    const store = new PreferencesStore(memory(JSON.stringify(stored)))
    expect({
      version: 1,
      sendKey: store.sendKey.peek(),
      spellCheck: store.spellCheck.peek(),
      replyThreadsInSidePane: store.replyThreadsInSidePane.peek(),
      notificationSounds: store.notificationSounds.peek(),
      appBadge: store.appBadge.peek(),
    }).toEqual(stored)
  })

  it("applies a choice at once and keeps it for the next start", () => {
    const storage = memory()
    const store = new PreferencesStore(storage)
    const seen: boolean[] = []
    const stop = effect(() => void seen.push(store.spellCheck.get()))
    store.set("spellCheck", false)
    expect(seen).toEqual([true, false])
    expect(new PreferencesStore(storage).spellCheck.peek()).toBe(false)
    stop()
  })

  it("follows a choice made in another tab, and no other key", () => {
    const store = new PreferencesStore(memory())
    store.storageChanged({ key: PREFERENCES_STORAGE_KEY, newValue: JSON.stringify({ sendKey: "modEnter" }) })
    expect(store.sendKey.peek()).toBe("modEnter")
    store.storageChanged({ key: "other", newValue: null })
    expect(store.sendKey.peek()).toBe("modEnter")
  })

  it("keeps a choice for the page when storage is full", () => {
    const store = new PreferencesStore({
      getItem: () => null,
      setItem: () => {
        throw new Error("quota")
      },
    })
    store.set("sendKey", "modEnter")
    expect(store.sendKey.peek()).toBe("modEnter")
  })
})
