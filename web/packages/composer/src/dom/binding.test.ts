// @vitest-environment happy-dom
import type { UserID } from "@inline/ids"
import { manualTime, signal } from "@inline/reactive"
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { createComposerController, type ComposerOptions, type SendRequest } from "../controller"
import { collapsed, docLines, type ComposerEntity } from "../model"
import { loadPasteModule, type PasteModule } from "../clipboard"
import { INTERNAL_MIME } from "../internal"
import { attachComposer } from "./binding"
import { domPointToOffset, offsetToDomPoint, readDomText, writeSelection } from "./selection"

const safeUrl = (url: string) => (/^https?:\/\//.test(url) ? url : null)
const user = "42" as UserID

const cleanups: (() => void)[] = []
afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
  vi.restoreAllMocks()
  document.body.replaceChildren()
})

const mount = (
  initial: { text: string; entities?: ComposerEntity[] } = { text: "" },
  overrides: Partial<ComposerOptions> = {},
) => {
  const time = manualTime()
  const sent: SendRequest[] = []
  const saves: string[] = []
  const files: File[][] = []
  const controller = createComposerController({
    clock: time,
    safeUrl,
    send: (request) => {
      sent.push(request)
      return { status: "accepted" }
    },
    saveDraft: (text) => saves.push(text),
    onFiles: (f) => files.push([...f]),
    initial: { ...initial, revision: 1 },
    ...overrides,
  })
  const root = document.createElement("div")
  document.body.appendChild(root)
  const detach = attachComposer(root, controller, {
    classNames: { bold: "b-class", mention: "m-class", atom: "atom-class", line: "line-class" },
    placeholder: "Message",
  })
  cleanups.push(detach)
  root.focus()
  return { root, controller, sent, saves, files, time, detach }
}

const lines = (root: HTMLElement) => [...root.children] as HTMLElement[]

const setCaret = (node: Node, offset: number) => {
  document.getSelection()!.setBaseAndExtent(node, offset, node, offset)
}

const fire = (target: EventTarget, event: Event) => {
  target.dispatchEvent(event)
  return event.defaultPrevented
}

const beforeInput = (inputType: string, data?: string) =>
  new InputEvent("beforeinput", { inputType, data: data ?? null, bubbles: true, cancelable: true })

const key = (k: string, init: KeyboardEventInit = {}) =>
  new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true, ...init })

const rich = () => ({
  text: "hello bold @Mo\n\nend",
  entities: [
    { type: "bold", offset: 6, length: 4 },
    { type: "mention", offset: 11, length: 3, userId: user },
  ] as ComposerEntity[],
})

describe("rendering", () => {
  it("renders one block per line with marks, atoms and fillers, using text nodes only", () => {
    const { root } = mount(rich())
    expect(root.getAttribute("contenteditable")).toBe("true")
    expect(root.getAttribute("role")).toBe("textbox")
    const [first, empty, last] = lines(root)
    expect(lines(root)).toHaveLength(3)
    for (const line of lines(root)) {
      expect(line.getAttribute("dir")).toBe("auto")
      expect(line.classList.contains("line-class")).toBe(true)
    }
    const nodes = [...first!.childNodes]
    expect(nodes.map((n) => n.nodeName)).toEqual(["#text", "SPAN", "#text", "SPAN", "BR"])
    const bold = nodes[1] as HTMLElement
    expect(bold.getAttribute("data-marks")).toBe("bold")
    expect(bold.classList.contains("b-class")).toBe(true)
    const atom = nodes[3] as HTMLElement
    expect(atom.getAttribute("contenteditable")).toBe("false")
    expect(atom.textContent).toBe("@Mo")
    expect(atom.className).toBe("atom-class m-class")
    expect([...empty!.childNodes].map((n) => n.nodeName)).toEqual(["BR"])
    expect(last!.textContent).toBe("end")
    expect(readDomText(root)).toBe(rich().text)
  })

  it("puts markup in the text as text", () => {
    const { root } = mount({ text: '<img src=x onerror="globalThis.__composerPwned = 1"><b>x</b>' })
    expect(root.querySelector("img")).toBeNull()
    expect(root.querySelector("b")).toBeNull()
    expect(root.textContent).toContain("<img")
    expect((globalThis as { __composerPwned?: unknown }).__composerPwned).toBeUndefined()
  })

  it("marks the empty state for the placeholder", () => {
    const { root, controller } = mount()
    expect(root.hasAttribute("data-empty")).toBe(true)
    expect(root.getAttribute("data-placeholder")).toBe("Message")
    controller.insertText("x")
    expect(root.hasAttribute("data-empty")).toBe(false)
  })

  it("touches only the changed line", () => {
    const { root, controller } = mount({ text: "one\ntwo\nthree" })
    const before = lines(root)
    const firstText = before[0]!.firstChild
    const lastText = before[2]!.firstChild
    controller.setSelection(collapsed(7))
    controller.insertText("!")
    const after = lines(root)
    expect(after).toEqual(before)
    expect(after[0]!.firstChild).toBe(firstText)
    expect(after[2]!.firstChild).toBe(lastText)
    expect(after[1]!.textContent).toBe("two!")
  })

  it("inserts and removes line elements for Enter and joins", () => {
    const { root, controller } = mount({ text: "ab\ncd" })
    const [a, c] = lines(root)
    controller.setSelection(collapsed(1))
    controller.insertLineBreak()
    expect(lines(root).map((l) => l.textContent)).toEqual(["a", "b", "cd"])
    expect(lines(root)[2]).toBe(c)
    expect(lines(root)[0]).toBe(a)
    controller.undo()
    expect(lines(root).map((l) => l.textContent)).toEqual(["ab", "cd"])
  })
})

describe("selection mapping", () => {
  it("maps every model offset to the DOM and back", () => {
    const { root, controller } = mount(rich())
    const text = controller.doc.peek().text
    for (let offset = 0; offset <= text.length; offset++) {
      if (offset > 11 && offset < 14) continue // inside the atom
      const point = offsetToDomPoint(root, offset)
      expect(domPointToOffset(root, point.node, point.offset)).toBe(offset)
    }
  })

  it("snaps points inside an atom to its edges", () => {
    const { root } = mount(rich())
    const atom = root.querySelector("[data-atom]")!
    expect(domPointToOffset(root, atom.firstChild!, 0)).toBe(11)
    expect(domPointToOffset(root, atom.firstChild!, 2)).toBe(14)
  })

  it("prefers plain text at a mark boundary so typing is not formatted", () => {
    const { root } = mount({ text: "abcd", entities: [{ type: "bold", offset: 0, length: 2 }] })
    const point = offsetToDomPoint(root, 2)
    expect(point.node.nodeType).toBe(3)
    expect(point.node.parentElement?.hasAttribute("data-marks")).toBe(false)
    expect(point.offset).toBe(0)
  })

  it("maps root-level and line-level element points", () => {
    const { root } = mount({ text: "ab\n\ncd" })
    expect(domPointToOffset(root, root, 0)).toBe(0)
    expect(domPointToOffset(root, root, 2)).toBe(4)
    expect(domPointToOffset(root, root, 3)).toBe(6)
    expect(domPointToOffset(root, lines(root)[1]!, 0)).toBe(3)
    expect(domPointToOffset(root, document.body, 0)).toBeNull()
  })

  it("puts the DOM caret where the model says after an edit", () => {
    const { root, controller } = mount({ text: "ab" })
    controller.setSelection(collapsed(1))
    controller.insertText("X")
    const selection = document.getSelection()!
    expect(domPointToOffset(root, selection.focusNode!, selection.focusOffset)).toBe(2)
  })
})

describe("triple click", () => {
  it("selects the line without its line break; a drag keeps what it selected", () => {
    const { root, controller } = mount({ text: "first line\nsecond line" })
    const [first, second] = lines(root)
    // What a browser selects: up to the start of the next line.
    const select = () => document.getSelection()!.setBaseAndExtent(first!.firstChild!, 0, second!, 0)
    const up = (detail: number) => fire(root, new MouseEvent("mouseup", { detail, bubbles: true }))
    select()
    up(1)
    fire(document, new Event("selectionchange"))
    expect(controller.doc.peek().selection).toEqual({ anchor: 0, focus: 11 })
    up(3)
    expect(controller.doc.peek().selection).toEqual({ anchor: 0, focus: 10 })
    controller.insertText("X")
    expect(controller.doc.peek().text).toBe("X\nsecond line")
  })
})

describe("the caret in a long text", () => {
  const box = (top: number) => ({ top, bottom: top + 20, height: 20 }) as DOMRect

  /** Lines of 20 px in a surface of 100 px, with 10 px of padding. */
  const layOut = (root: HTMLElement) => {
    root.style.padding = "10px"
    const place = (node: Node) => {
      const line = lines(root).findIndex((candidate) => candidate === node || candidate.contains(node))
      return box(10 + line * 20 - root.scrollTop)
    }
    vi.spyOn(root, "clientHeight", "get").mockReturnValue(100)
    vi.spyOn(root, "scrollHeight", "get").mockImplementation(() => lines(root).length * 20 + 20)
    vi.spyOn(Range.prototype, "getClientRects").mockImplementation(function (this: Range) {
      // An empty line has no caret box.
      return (this.startContainer.nodeType === 3 ? [place(this.startContainer)] : []) as unknown as DOMRectList
    })
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      return this === root ? box(0) : place(this)
    })
  }

  it("stays in sight after a paste, a new line, undo and redo", () => {
    const { root, controller } = mount()
    layOut(root)
    controller.paste({ text: Array.from({ length: 20 }, (_, i) => `line ${i}`).join("\n") })
    expect(root.scrollTop).toBe(20 * 20 + 20 - 100)
    controller.insertLineBreak()
    expect(root.scrollTop).toBe(21 * 20 + 20 - 100)
    controller.setSelection(collapsed(0))
    controller.paste({ text: "top " })
    expect(root.scrollTop).toBe(0)
    controller.undo()
    controller.undo()
    controller.undo()
    root.scrollTop = 0
    controller.redo()
    expect(root.scrollTop).toBe(20 * 20 + 20 - 100)
  })
})

describe("read-back of browser typing", () => {
  it("reads typed text back into the model without touching the DOM", () => {
    const { root, controller } = mount({ text: "abcd", entities: [{ type: "bold", offset: 1, length: 2 }] })
    const span = root.querySelector("[data-marks]")!
    const text = span.firstChild as Text
    text.data = "bXc"
    setCaret(text, 2)
    fire(root, new Event("input", { bubbles: true }))
    expect(controller.doc.peek().text).toBe("abXcd")
    expect(controller.doc.peek().entities).toEqual([{ type: "bold", offset: 1, length: 3 }])
    expect(span.firstChild).toBe(text)
  })

  it("re-renders a line the browser formatted differently from the model", () => {
    const { root, controller } = mount({ text: "ab", entities: [{ type: "bold", offset: 0, length: 2 }] })
    const text = root.querySelector("[data-marks]")!.firstChild as Text
    // The browser typed at the trailing edge, into the bold span.
    text.data = "abX"
    setCaret(text, 3)
    fire(root, new Event("input", { bubbles: true }))
    expect(controller.doc.peek().text).toBe("abX")
    expect(controller.doc.peek().entities).toEqual([{ type: "bold", offset: 0, length: 2 }])
    const nodes = [...lines(root)[0]!.childNodes]
    expect(nodes.map((n) => n.textContent)).toEqual(["ab", "X"])
    expect(nodes[1]!.nodeType).toBe(3)
  })

  it("reads browser-made lines and loose text", () => {
    const { root, controller } = mount({ text: "ab" })
    const extra = document.createElement("div")
    extra.textContent = "new line"
    root.appendChild(extra)
    root.appendChild(document.createTextNode("loose"))
    fire(root, new Event("input", { bubbles: true }))
    expect(controller.doc.peek().text).toBe("ab\nnew line\nloose")
    expect(lines(root)).toHaveLength(3)
    expect([...root.childNodes].every((n) => (n as Element).hasAttribute?.("data-line"))).toBe(true)
  })

  /** The browser's own change during a composition: the text it shows now, the caret, and `input`. */
  const compose = (root: HTMLElement, node: Text, text: string, caret = text.length) => {
    node.data = text
    setCaret(node, caret)
    fire(root, new Event("input", { bubbles: true }))
  }

  it("reads a composition into the model as it is typed, and renders nothing until it ends", () => {
    const { root, controller } = mount({ text: "a" })
    const text = lines(root)[0]!.firstChild as Text
    setCaret(text, 1)
    fire(root, new CompositionEvent("compositionstart", { bubbles: true }))
    compose(root, text, "aにほ")
    expect(controller.doc.peek().text).toBe("aにほ")
    expect(fire(root, key("Enter", { isComposing: true }))).toBe(false)
    compose(root, text, "a日本")
    fire(root, new CompositionEvent("compositionend", { bubbles: true, data: "日本" }))
    expect(controller.doc.peek().text).toBe("a日本")
    expect(controller.doc.peek().selection).toEqual(collapsed(3))
    expect(lines(root)[0]!.firstChild).toBe(text)
    // The whole word is one step, however many times the input method changed it.
    controller.undo()
    expect(controller.doc.peek().text).toBe("a")
    expect(controller.canUndo.peek()).toBe(false)
  })

  it("sends, saves and suggests with the word being composed", async () => {
    const { root, controller, sent, saves } = mount({ text: "" })
    const line = lines(root)[0]!
    const text = document.createTextNode("")
    line.prepend(text)
    fire(root, new CompositionEvent("compositionstart", { bubbles: true }))
    compose(root, text, "@mo")
    expect(controller.canSend.peek()).toBe(true)
    expect(controller.autocomplete.peek()).toMatchObject({ kind: "mention", query: "mo" })
    fire(window, new Event("pagehide"))
    expect(saves).toEqual(["@mo"])
    await controller.send()
    expect(sent.map((s) => s.text)).toEqual(["@mo"])
  })

  it("Send during a composition ends it: the sent text is not read back", async () => {
    const { root, controller, sent } = mount({ text: "hello " })
    const text = lines(root)[0]!.firstChild as Text
    fire(root, new CompositionEvent("compositionstart", { bubbles: true }))
    compose(root, text, "hello world")
    const sending = controller.send()
    expect(readDomText(root)).toBe("")
    expect(document.activeElement).toBe(root)
    // What the browser says late about the old composition.
    fire(root, new Event("input", { bubbles: true }))
    fire(root, new CompositionEvent("compositionend", { bubbles: true, data: "world" }))
    await sending
    expect(sent.map((s) => s.text)).toEqual(["hello world"])
    expect(controller.doc.peek().text).toBe("")
    expect(readDomText(root)).toBe("")
    // The next word composes as usual.
    const next = document.createTextNode("")
    lines(root)[0]!.prepend(next)
    fire(root, new CompositionEvent("compositionstart", { bubbles: true }))
    compose(root, next, "次")
    expect(controller.doc.peek().text).toBe("次")
  })

  it("a change made elsewhere during a composition is kept, not typed over", () => {
    const { root, controller } = mount({ text: "" })
    const text = document.createTextNode("")
    lines(root)[0]!.prepend(text)
    fire(root, new CompositionEvent("compositionstart", { bubbles: true }))
    compose(root, text, "に")
    controller.putBack({ ...controller.doc.peek(), text: "refused", entities: [] })
    expect(readDomText(root)).toBe("refused\nに")
    fire(root, new CompositionEvent("compositionend", { bubbles: true, data: "に" }))
    expect(controller.doc.peek().text).toBe("refused\nに")
  })

  it("keeps a pending format through a composition, and a cancelled one leaves no step", () => {
    const { root, controller } = mount({ text: "ab" })
    const text = lines(root)[0]!.firstChild as Text
    setCaret(text, 2)
    fire(document, new Event("selectionchange"))
    controller.toggleMark("bold")
    fire(root, new CompositionEvent("compositionstart", { bubbles: true }))
    compose(root, text, "abに")
    compose(root, text, "ab日本")
    expect(controller.doc.peek().entities).toEqual([{ type: "bold", offset: 2, length: 2 }])
    fire(root, new CompositionEvent("compositionend", { bubbles: true }))
    expect(root.querySelector("[data-marks]")?.textContent).toBe("日本")

    const other = mount({ text: "x" })
    const node = lines(other.root)[0]!.firstChild as Text
    setCaret(node, 1)
    fire(other.root, new CompositionEvent("compositionstart", { bubbles: true }))
    compose(other.root, node, "xに")
    compose(other.root, node, "x")
    fire(other.root, new CompositionEvent("compositionend", { bubbles: true }))
    expect(other.controller.doc.peek().text).toBe("x")
    expect(other.controller.canUndo.peek()).toBe(false)
  })

  it("the bold shortcut waits for the end of the composition", () => {
    const { root, controller } = mount({ text: "**b*" })
    const text = lines(root)[0]!.firstChild as Text
    setCaret(text, 4)
    fire(root, new CompositionEvent("compositionstart", { bubbles: true }))
    compose(root, text, "**b**")
    expect(controller.doc.peek().text).toBe("**b**")
    fire(root, new CompositionEvent("compositionend", { bubbles: true }))
    expect(controller.doc.peek().text).toBe("b")
    expect(controller.doc.peek().entities).toEqual([{ type: "bold", offset: 0, length: 1 }])
  })

  it("leaving the field ends a composition the browser did not end", () => {
    const { root, controller } = mount({ text: "a" })
    const text = lines(root)[0]!.firstChild as Text
    fire(root, new CompositionEvent("compositionstart", { bubbles: true }))
    compose(root, text, "ab")
    root.blur()
    controller.insertText("c")
    expect(readDomText(root)).toBe("abc")
  })
})

describe("beforeinput routing", () => {
  it("takes Enter, formatting, undo and redo through the model", () => {
    const { root, controller } = mount({ text: "word" })
    setCaret(lines(root)[0]!.firstChild!, 2)
    expect(fire(root, beforeInput("insertParagraph"))).toBe(true)
    expect(controller.doc.peek().text).toBe("wo\nrd")
    expect(lines(root)).toHaveLength(2)
    expect(fire(root, beforeInput("historyUndo"))).toBe(true)
    expect(controller.doc.peek().text).toBe("word")
    expect(fire(root, beforeInput("historyRedo"))).toBe(true)
    expect(controller.doc.peek().text).toBe("wo\nrd")
    const first = lines(root)[0]!.firstChild!
    document.getSelection()!.setBaseAndExtent(first, 0, first, 2)
    expect(fire(root, beforeInput("formatBold"))).toBe(true)
    expect(controller.doc.peek().entities).toEqual([{ type: "bold", offset: 0, length: 2 }])
    expect(fire(root, beforeInput("formatJustifyCenter"))).toBe(true)
  })

  it("deletes an atom as a unit, and leaves plain deletion to the browser", () => {
    const { root, controller } = mount(rich())
    const after = lines(root)[0]!
    // Caret right after the atom: between the atom span and the filler.
    setCaret(after, 4)
    expect(fire(root, beforeInput("deleteContentBackward"))).toBe(true)
    expect(controller.doc.peek().text).toBe("hello bold \n\nend")
    expect(controller.doc.peek().entities.some((e) => e.type === "mention")).toBe(false)
    setCaret(lines(root)[2]!.firstChild!, 2)
    expect(fire(root, beforeInput("deleteContentBackward"))).toBe(false)
  })

  it("joins lines through the model", () => {
    const { root, controller } = mount({ text: "ab\ncd" })
    setCaret(lines(root)[1]!.firstChild!, 0)
    expect(fire(root, beforeInput("deleteContentBackward"))).toBe(true)
    expect(controller.doc.peek().text).toBe("abcd")
    expect(lines(root)).toHaveLength(1)
  })

  it("types through the model when a mark is pending", () => {
    const { root, controller } = mount({ text: "ab" })
    setCaret(lines(root)[0]!.firstChild!, 2)
    controller.toggleMark("bold")
    expect(fire(root, beforeInput("insertText", "c"))).toBe(true)
    expect(controller.doc.peek().entities).toEqual([{ type: "bold", offset: 2, length: 1 }])
    expect(root.querySelector("[data-marks]")?.textContent).toBe("c")
  })

  it("never lets the browser insert pasted or dropped HTML", () => {
    const { root } = mount()
    expect(fire(root, beforeInput("insertFromPaste"))).toBe(true)
    expect(fire(root, beforeInput("insertFromDrop"))).toBe(true)
  })
})

describe("keys", () => {
  it("sends on Enter and inserts a line on Shift+Enter", async () => {
    const { root, controller, sent } = mount({ text: "hi" })
    setCaret(lines(root)[0]!.firstChild!, 2)
    expect(fire(root, key("Enter", { shiftKey: true }))).toBe(true)
    expect(controller.doc.peek().text).toBe("hi\n")
    expect(fire(root, key("Enter"))).toBe(true)
    await Promise.resolve()
    expect(sent.map((s) => s.text)).toEqual(["hi"])
    expect(controller.doc.peek().text).toBe("")
    expect(lines(root)).toHaveLength(1)
  })

  it("ignores keys during composition and plain letters", () => {
    const { root } = mount({ text: "x" })
    expect(fire(root, key("Enter", { isComposing: true }))).toBe(false)
    expect(fire(root, key("Enter", { keyCode: 229 } as KeyboardEventInit))).toBe(false)
    expect(fire(root, key("a"))).toBe(false)
  })

  it("names Return by what it does", () => {
    const sendKey = signal<"enter" | "modEnter">("enter")
    const { root } = mount({ text: "" }, { sendKey })
    expect(root.getAttribute("enterkeyhint")).toBe("send")
    sendKey.set("modEnter")
    expect(root.getAttribute("enterkeyhint")).toBe("enter")
  })

  it("stops handling events after detach", () => {
    const { root, controller, detach } = mount({ text: "x" })
    detach()
    expect(fire(root, key("Enter", { shiftKey: true }))).toBe(false)
    expect(controller.doc.peek().text).toBe("x")
  })
})

describe("clipboard", () => {
  // Rich text is read by a module that comes later; the test below that waits for one brings its own.
  beforeAll(() => loadPasteModule())

  const clipboard = (type: string, data: Record<string, string>, files: File[] = []) => {
    const transfer = new DataTransfer()
    for (const [format, value] of Object.entries(data)) transfer.setData(format, value)
    for (const file of files) transfer.items.add(file)
    return new ClipboardEvent(type, { clipboardData: transfer, bubbles: true, cancelable: true })
  }

  it("attaches an image dragged or copied from a web page, whatever comes with it", () => {
    const { root, controller, files } = mount({ text: "ab" })
    const image = new File(["x"], "photo.png", { type: "image/png" })
    const url = "https://example.com/photo.png"
    const page = { "text/html": `<img src="${url}">`, "text/uri-list": url }
    const drop = (data: Record<string, string>) => {
      const event = new Event("drop", { bubbles: true, cancelable: true })
      Object.defineProperty(event, "dataTransfer", { value: clipboard("copy", data, [image]).clipboardData })
      return fire(root, event)
    }
    expect(drop(page)).toBe(true)
    // Firefox adds the address as text.
    drop({ ...page, "text/plain": url })
    fire(root, clipboard("paste", { ...page, "text/plain": url }, [image]))
    expect(files.map((list) => list.map((file) => file.name))).toEqual([["photo.png"], ["photo.png"], ["photo.png"]])
    expect(controller.doc.peek().text).toBe("ab")
    // A selection from a document, with a picture of it: the text.
    drop({ "text/html": "<b>c</b>", "text/plain": "c" })
    expect(files).toHaveLength(3)
  })

  it("copies rich text for other apps, and pastes its own payload back first", () => {
    const { root, controller } = mount(rich())
    controller.selectAll()
    writeSelection(root, controller.doc.peek().selection)
    const copy = clipboard("copy", {})
    expect(fire(root, copy)).toBe(true)
    const data = copy.clipboardData!
    expect(data.getData("text/html")).toBe("hello <b>bold</b> @Mo<br><br>end")
    controller.deleteSelection()
    fire(root, clipboard("paste", Object.fromEntries([...data.types].map((type) => [type, data.getData(type)]))))
    expect(controller.doc.peek().entities.map((entity) => entity.type)).toEqual(["bold", "mention"])
  })

  it("pastes sanitized HTML at the caret", () => {
    const { root, controller } = mount({ text: "ab" })
    setCaret(lines(root)[0]!.firstChild!, 1)
    const event = clipboard("paste", { "text/html": "<b>X</b><script>1</script>", "text/plain": "X" })
    expect(fire(root, event)).toBe(true)
    expect(controller.doc.peek().text).toBe("aXb")
    expect(controller.doc.peek().entities).toEqual([{ type: "bold", offset: 1, length: 1 }])
    expect(root.querySelector("script")).toBeNull()
  })

  it("reads an HTML paste inside the event: its plain text is there at once and takes the formatting when the paste module arrives, before what was typed meanwhile", async () => {
    let arrive!: (module: PasteModule) => void
    const loadPaste = () => new Promise<PasteModule>((resolve) => (arrive = resolve))
    const { root, controller } = mount({ text: "ab" }, { loadPaste })
    setCaret(lines(root)[0]!.firstChild!, 1)
    const event = clipboard("paste", { "text/html": "<b>X</b>", "text/plain": "X" })
    expect(fire(root, event)).toBe(true)
    // The event is over; its DataTransfer is gone.
    event.clipboardData!.clearData()
    expect(readDomText(root)).toBe("aXb")
    expect(controller.hasLatePaste()).toBe(true)
    // The user types at the caret, through the browser (read back from the DOM).
    const text = lines(root)[0]!.firstChild!
    text.nodeValue = "aXyzb"
    setCaret(text, 4)
    fire(root, new InputEvent("input", { inputType: "insertText", data: "z", bubbles: true }))
    expect(controller.doc.peek()).toMatchObject({ text: "aXyzb", entities: [] })
    arrive(await import("../paste"))
    await controller.latePastes()
    expect(controller.doc.peek().text).toBe("aXyzb")
    expect(controller.doc.peek().entities).toEqual([{ type: "bold", offset: 1, length: 1 }])
    // The caret stays after what was typed.
    expect(controller.doc.peek().selection).toEqual({ anchor: 4, focus: 4 })
    expect(readDomText(root)).toBe("aXyzb")
  })

  it("round-trips a copy with a mention through paste", () => {
    const { root, controller } = mount(rich())
    const first = lines(root)[0]!
    document.getSelection()!.setBaseAndExtent(first.childNodes[1]!.firstChild!, 0, first, 4)
    const copy = clipboard("copy", {})
    fire(root, copy)
    const data = { "text/plain": copy.clipboardData!.getData("text/plain"), [INTERNAL_MIME]: copy.clipboardData!.getData(INTERNAL_MIME) }
    controller.setDraft({ text: "", revision: 9 })
    fire(root, clipboard("paste", data))
    expect(controller.doc.peek().entities.map((e) => e.type)).toEqual(["bold", "mention"])
  })

  it("pastes plain text after Mod+Shift+V", () => {
    const { root, controller } = mount({ text: "" }, { platform: "other" })
    fire(root, key("V", { ctrlKey: true, shiftKey: true }))
    fire(root, clipboard("paste", { "text/html": "<b>X</b>", "text/plain": "X" }))
    expect(controller.doc.peek().entities).toEqual([])
  })

  it("hands pasted files to the attachment hook", () => {
    const { root, files } = mount()
    fire(root, clipboard("paste", {}, [new File(["x"], "a.png", { type: "image/png" })]))
    expect(files.map((f) => f.map((x) => x.name))).toEqual([["a.png"]])
  })

  it("pastes the file when an image copied from a page comes with HTML and no text", () => {
    const { root, controller, files } = mount()
    const image = new File(["x"], "image.png", { type: "image/png" })
    fire(root, clipboard("paste", { "text/html": '<img src="https://example.test/a.png">' }, [image]))
    expect(files.map((f) => f.map((x) => x.name))).toEqual([["image.png"]])
    expect(controller.doc.peek().text).toBe("")
  })

  it("pastes the text when a document selection comes with a picture of itself", () => {
    const { root, controller, files } = mount()
    const picture = new File(["x"], "selection.png", { type: "image/png" })
    fire(root, clipboard("paste", { "text/html": "<table><tr><td>A1</td></tr></table>", "text/plain": "A1" }, [picture]))
    expect(files).toEqual([])
    expect(controller.doc.peek().text).toBe("A1")
  })

  it("copies the selection as text and as the internal format", () => {
    const { root } = mount(rich())
    const first = lines(root)[0]!
    document.getSelection()!.setBaseAndExtent(first.childNodes[1]!.firstChild!, 0, first, 4)
    const event = clipboard("copy", {})
    expect(fire(root, event)).toBe(true)
    expect(event.clipboardData!.getData("text/plain")).toBe("bold @Mo")
    const payload = JSON.parse(event.clipboardData!.getData(INTERNAL_MIME)) as { v: number; body: string; mac: string }
    expect(payload.v).toBe(2)
    expect(payload.mac).toMatch(/^[0-9a-f]{64}$/)
    expect(JSON.parse(payload.body)).toMatchObject({
      v: 1,
      text: "bold @Mo",
      entities: [{ type: "bold", offset: 0, length: 4 }, { type: "mention", offset: 5, length: 3 }],
    })
  })
})

describe("drafts on hide", () => {
  it("flushes the pending draft on pagehide", () => {
    const { controller, saves } = mount()
    controller.insertText("keep")
    window.dispatchEvent(new Event("pagehide"))
    expect(saves).toEqual(["keep"])
  })
})

describe("render model agreement", () => {
  it("renders exactly what docLines describes", () => {
    const { root, controller } = mount(rich())
    const model = docLines(controller.doc.peek())
    expect(lines(root).map((l) => l.textContent)).toEqual(model.map((l) => l.text))
  })
})
