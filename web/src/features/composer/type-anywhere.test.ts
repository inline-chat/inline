import { signal } from "@inline/reactive"
import { describe, expect, it } from "vitest"
import type { ComposerModel } from "./model"
import { listenTypeAnywhere } from "./type-anywhere"

/** A document stand-in that records listeners, and a composer stand-in that records focus. */
const setup = () => {
  const listeners = new Map<string, (event: unknown) => void>()
  const doc = {
    addEventListener: (type: string, fn: (event: unknown) => void) => listeners.set(type, fn),
    removeEventListener: (type: string) => listeners.delete(type),
  } as unknown as Document
  const focused = signal(false)
  let focusCalls = 0
  const pasted: { data: unknown; plain: boolean | undefined }[] = []
  const model = {
    focused,
    platform: "mac",
    paste: (data: unknown, options: { plain?: boolean } = {}) => {
      pasted.push({ data, plain: options.plain })
      return true
    },
    focus: () => {
      focusCalls += 1
      focused.set(true)
      return true
    },
  } as unknown as ComposerModel
  const press = (key: string, extra: Record<string, unknown> = {}) =>
    listeners.get("keydown")?.({ key, shiftKey: false, ctrlKey: false, metaKey: false, altKey: false, target: null, ...extra })
  /** A paste with `target` as the page's selection and `active` holding focus. Returns whether the browser's own was prevented. */
  const paste = (data: unknown, extra: { target?: unknown; active?: unknown } = {}) => {
    ;(doc as { activeElement?: unknown }).activeElement = extra.active ?? null
    let prevented = false
    listeners.get("paste")?.({ clipboardData: data, target: extra.target ?? null, defaultPrevented: false, preventDefault: () => (prevented = true) })
    return prevented
  }
  return { doc, model, focused, press, paste, pasted, listeners, focusCalls: () => focusCalls }
}

describe("type anywhere", () => {
  it("focuses the active composer for a typed character, once", () => {
    const t = setup()
    const keys: string[] = []
    const stop = listenTypeAnywhere(t.doc, () => t.model, (key) => keys.push(key))
    t.press("h")
    t.press("i")
    expect(t.focusCalls()).toBe(1)
    expect(keys).toEqual(["h"])
    stop()
    expect(t.listeners.size).toBe(0)
  })

  it("ignores shortcuts, editable targets, and having no composer", () => {
    const t = setup()
    let active: ComposerModel | null = null
    const stop = listenTypeAnywhere(t.doc, () => active)
    t.press("a")
    active = t.model
    t.press("k", { metaKey: true })
    t.press("a", { target: { closest: () => null, isContentEditable: true, localName: "div" } })
    t.press("a", { target: { closest: () => null, isContentEditable: false, localName: "input", type: "text" } })
    expect(t.focusCalls()).toBe(0)
    t.press("a", { target: { closest: () => null, isContentEditable: false, localName: "input", type: "checkbox" } })
    expect(t.focusCalls()).toBe(1)
    stop()
  })

  it("hands a paste no field would take to the composer, once, and keeps Paste and Match Style plain", () => {
    const t = setup()
    const stop = listenTypeAnywhere(t.doc, () => t.model)
    expect(t.paste("a")).toBe(true)
    t.press("V", { metaKey: true, shiftKey: true })
    t.paste("b")
    t.press("v", { metaKey: true })
    t.paste("c")
    expect(t.pasted).toEqual([
      { data: "a", plain: false },
      { data: "b", plain: true },
      { data: "c", plain: false },
    ])
    stop()
    expect(t.listeners.size).toBe(0)
  })

  it("leaves a paste to the field, dialog or composer that has focus, and to no composer", () => {
    const t = setup()
    let active: ComposerModel | null = t.model
    const stop = listenTypeAnywhere(t.doc, () => active)
    const field = { closest: () => null, isContentEditable: false, localName: "input", type: "text" }
    const inDialog = { closest: () => ({}), isContentEditable: false, localName: "button" }
    expect(t.paste("a", { target: field })).toBe(false)
    expect(t.paste("a", { active: field })).toBe(false)
    expect(t.paste("a", { active: inDialog })).toBe(false)
    t.focused.set(true)
    expect(t.paste("a")).toBe(false)
    t.focused.set(false)
    active = null
    expect(t.paste("a")).toBe(false)
    expect(t.pasted).toEqual([])
    stop()
  })
})
