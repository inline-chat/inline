import { signal } from "@inline/reactive"
import { describe, expect, it } from "vitest"
import { BoundToggle } from "./controls"
import { PreferencesStore } from "./preferences"

describe("BoundToggle", () => {
  it("shows the setting, writes through, and follows changes from elsewhere", () => {
    const store = new PreferencesStore()
    const bound = new BoundToggle(store.spellCheck, (on) => store.set("spellCheck", on))
    expect(bound.toggle.pressed.peek()).toBe(true)
    bound.toggle.toggle()
    expect(store.spellCheck.peek()).toBe(false)
    store.set("spellCheck", true)
    expect(bound.toggle.pressed.peek()).toBe(true)
    bound.dispose()
    store.set("spellCheck", false)
    expect(bound.toggle.pressed.peek()).toBe(true)
  })

  it("does not write a change from elsewhere back", () => {
    const source = signal(false)
    const written: boolean[] = []
    const bound = new BoundToggle(source, (on) => void written.push(on))
    source.set(true)
    expect(bound.toggle.pressed.peek()).toBe(true)
    expect(written).toEqual([])
    bound.dispose()
  })

  it("springs back when the write is refused", () => {
    const source = signal(false)
    const bound = new BoundToggle(source, () => {})
    bound.toggle.toggle()
    expect(bound.toggle.pressed.peek()).toBe(false)
    bound.dispose()
  })

  it("can start disabled", () => {
    const bound = new BoundToggle(signal(true), () => {}, { disabled: true })
    bound.toggle.toggle()
    expect(bound.toggle.pressed.peek()).toBe(true)
    bound.dispose()
  })
})
