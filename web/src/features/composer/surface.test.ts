// @vitest-environment happy-dom
/** The editor element with the real model and binding: paste handed to it, Escape with files above it, and focus given back. */
import { messageId } from "@inline/ids"
import { manualTime, signal } from "@inline/reactive"
import { afterEach, describe, expect, it } from "vitest"
import type { AttachmentId } from "@inline/core-protocol"
import type { PendingAttachment } from "./attachments"
import { createComposerModel, type ComposerModel } from "./model"
import { listenTypeAnywhere } from "./type-anywhere"

const cleanup: (() => void)[] = []
afterEach(() => {
  for (const stop of cleanup.splice(0).reverse()) stop()
  document.body.replaceChildren()
})

const add = <K extends keyof HTMLElementTagNameMap>(tag: K, into: Element = document.body) => {
  const element = document.createElement(tag)
  into.append(element)
  return element
}

const setup = () => {
  const files: File[] = []
  const left: string[] = []
  const items = signal<readonly PendingAttachment[]>([])
  const attachments = {
    items,
    remove: (id: AttachmentId) => items.set(items.peek().filter((item) => item.id !== id)),
  }
  const model: ComposerModel = createComposerModel({
    clock: manualTime(),
    safeUrl: (url) => url,
    platform: "mac",
    send: () => ({ status: "accepted" }),
    onFiles: (added) => files.push(...added),
    onEscapeEmpty: () => left.push("list"),
  })
  const editor = add("div")
  const list = add("div")
  list.tabIndex = 0
  list.textContent = "a message"
  const detach = model.surface({ attachments }).attach(editor)
  cleanup.push(() => model.dispose(), () => detach?.())
  const attachFiles = (...ids: string[]) => items.set(ids.map((id) => ({ id }) as unknown as PendingAttachment))
  const ids = () => items.peek().map((item) => item.id as string)
  const escape = (init: KeyboardEventInit = {}) => {
    const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true, ...init })
    editor.dispatchEvent(event)
    return event.defaultPrevented
  }
  return { model, editor, list, files, left, attachFiles, ids, escape }
}

const clipboard = (types: Record<string, string>, files: File[] = []) => ({ files, getData: (type: string) => types[type] ?? "" })

const pasteAt = (target: Element, data: unknown) => {
  const event = new Event("paste", { bubbles: true, cancelable: true })
  Object.defineProperty(event, "clipboardData", { value: data })
  target.dispatchEvent(event)
  return event
}

describe("a paste while the message list has focus", () => {
  it("goes into the composer at its caret, once, and the composer has focus", () => {
    const t = setup()
    cleanup.push(listenTypeAnywhere(document, () => t.model))
    t.model.composer.insertText("ad")
    t.model.composer.setSelection({ anchor: 1, focus: 1 })
    t.list.focus()
    const event = pasteAt(t.list, clipboard({ "text/plain": "bc" }))
    expect(event.defaultPrevented).toBe(true)
    expect(t.model.composer.doc.peek().text).toBe("abcd")
    expect(document.activeElement).toBe(t.editor)
    // In the composer the paste is the composer's own.
    pasteAt(t.editor, clipboard({ "text/plain": "!" }))
    expect(t.model.composer.doc.peek().text).toBe("abc!d")
  })

  it("attaches files", () => {
    const t = setup()
    cleanup.push(listenTypeAnywhere(document, () => t.model))
    const photo = new File(["x"], "a.png", { type: "image/png" })
    t.list.focus()
    pasteAt(t.list, clipboard({}, [photo]))
    expect(t.files).toEqual([photo])
  })

  it("stays with another field, and with a dialog", () => {
    const t = setup()
    cleanup.push(listenTypeAnywhere(document, () => t.model))
    const find = add("input")
    find.focus()
    expect(pasteAt(find, clipboard({ "text/plain": "x" })).defaultPrevented).toBe(false)
    const button = add("button", add("dialog"))
    button.focus()
    expect(pasteAt(document.body, clipboard({ "text/plain": "x" })).defaultPrevented).toBe(false)
    expect(t.model.composer.doc.peek().text).toBe("")
  })
})

describe("Escape with files above the editor", () => {
  it("takes the last one off each time, with or without text, then leaves the empty composer", () => {
    const t = setup()
    t.attachFiles("a", "b", "c")
    expect(t.escape()).toBe(true)
    expect(t.ids()).toEqual(["a", "b"])
    t.model.composer.insertText("caption")
    t.escape()
    expect(t.ids()).toEqual(["a"])
    expect(t.model.composer.doc.peek().text).toBe("caption")
    t.model.composer.setDraft({ text: "", revision: 9 })
    t.escape()
    expect(t.ids()).toEqual([])
    expect(t.left).toEqual([])
    t.escape()
    expect(t.left).toEqual(["list"])
  })

  it("undoes the newer of the files and the banner first, as on the Mac", () => {
    const t = setup()
    t.model.composer.setReply({ messageId: messageId("5") })
    t.attachFiles("a")
    t.escape()
    expect(t.ids()).toEqual([])
    expect(t.model.composer.reply.peek()).not.toBeNull()

    t.model.composer.setReply(null)
    t.attachFiles("a")
    t.model.composer.startEdit({ messageId: messageId("6") }, { text: "old" })
    t.escape()
    expect(t.model.composer.editing.peek()).toBeNull()
    expect(t.ids()).toEqual(["a"])
    t.escape()
    expect(t.ids()).toEqual([])
  })

  it("leaves Escape to an open suggestion and to a composition", () => {
    const t = setup()
    t.attachFiles("a")
    t.escape({ isComposing: true })
    t.escape({ keyCode: 229 })
    expect(t.ids()).toEqual(["a"])
    t.model.composer.insertText("@a")
    t.escape()
    expect(t.model.composer.autocomplete.peek()).toBeNull()
    expect(t.ids()).toEqual(["a"])
    t.escape()
    expect(t.ids()).toEqual([])
  })
})

describe("shortcuts on a layout without Latin letters", () => {
  it("go by the key's place, in the editor and for a plain paste into it", () => {
    const t = setup()
    cleanup.push(listenTypeAnywhere(document, () => t.model))
    t.model.composer.insertText("word")
    t.model.composer.selectAll()
    const press = (target: Element, key: string, code: string, init: KeyboardEventInit = {}) =>
      target.dispatchEvent(new KeyboardEvent("keydown", { key, code, metaKey: true, bubbles: true, cancelable: true, ...init }))
    // Russian: the keys where C, X and Z are.
    press(t.editor, "С", "KeyC", { shiftKey: true })
    press(t.editor, "Ч", "KeyX", { shiftKey: true })
    expect(t.model.composer.doc.peek().entities.map((entity) => entity.type)).toEqual(["code", "strikethrough"])
    press(t.editor, "я", "KeyZ")
    expect(t.model.composer.doc.peek().entities.map((entity) => entity.type)).toEqual(["code"])
    // Dvorak types Latin letters: the letter counts, not its place.
    press(t.editor, "b", "KeyN")
    expect(t.model.composer.doc.peek().entities.map((entity) => entity.type)).toEqual(["bold", "code"])
    // Russian V, with Shift: the paste after it is plain.
    const internal = t.model.composer.clipboardPayload({ text: "x", entities: [{ type: "bold", offset: 0, length: 1 }] })
    const data = clipboard({ "text/plain": "x", "application/x-inline-composer": internal })
    t.list.focus()
    press(t.list, "М", "KeyV", { shiftKey: true })
    t.model.composer.setDraft({ text: "", revision: 99 })
    pasteAt(t.list, data)
    expect(t.model.composer.doc.peek()).toMatchObject({ text: "x", entities: [] })
  })
})

describe("focus given back by code", () => {
  it("puts the composer's selection back when the page's selection went elsewhere", async () => {
    const t = setup()
    t.model.composer.insertText("hello")
    t.model.composer.setSelection({ anchor: 1, focus: 3 })
    t.list.focus()
    // A secondary click selects the word under it on a Mac.
    getSelection()!.selectAllChildren(t.list)
    t.editor.focus()
    // From a field, Chrome has the caret at the start already, and reports it in a later task (happy-dom: at once).
    const later = (event: Event) => event.stopImmediatePropagation()
    window.addEventListener("selectionchange", later, true)
    getSelection()!.collapse(t.editor.querySelector("[data-line]"), 0)
    window.removeEventListener("selectionchange", later, true)
    await Promise.resolve()
    const selection = getSelection()!
    expect(t.editor.contains(selection.anchorNode)).toBe(true)
    expect([selection.anchorOffset, selection.focusOffset]).toEqual([1, 3])
  })

  it("leaves the caret where a press in the editor put it", async () => {
    const t = setup()
    t.model.composer.insertText("hello")
    t.list.focus()
    t.editor.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }))
    t.editor.focus()
    const line = document.createTreeWalker(t.editor, NodeFilter.SHOW_TEXT).nextNode()!
    getSelection()!.collapse(line, 2)
    await Promise.resolve()
    expect(getSelection()!.anchorOffset).toBe(2)
  })
})
