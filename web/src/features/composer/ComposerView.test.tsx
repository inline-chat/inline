// @vitest-environment happy-dom
/**
 * The composer view over the real model: the surface is attached, typing
 * updates only the placeholder and the send button (no component runs),
 * and the autocomplete popup appears and follows the cursor.
 * No untracked-read reports from Solid.
 */
import type { SendOutcome } from "@inline/composer"
import { userId } from "@inline/ids"
import { manualTime, signal } from "@inline/reactive"
import { mount, update, type Mounted } from "@inline/reactive/solid/testing"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { ComposerSuggestion } from "./autocomplete"
import { ComposerView } from "./ComposerView"
import { createComposerModel, type ComposerModel, type ComposerModelOptions } from "./model"

// StyleX is compiled by the app's build, not by Vitest: a stand-in whose classes name the styles applied.

const people = ["Ada Lovelace", "Alan Turing", "Grace Hopper"]
const rows = (query: string): ComposerSuggestion[] =>
  people
    .map((name, index) => ({ name, id: String(index + 1) }))
    .filter((p) => p.name.toLowerCase().includes(query.toLowerCase()))
    .map((p) => ({ id: p.id, title: p.name, item: { kind: "mention", atom: { type: "mention", userId: userId(p.id) }, label: `@${p.name}` } }))

let model: ComposerModel | undefined
let mounted: Mounted | undefined
let reports: string[] = []

beforeEach(() => {
  reports = []
  const record = (...args: unknown[]) => void reports.push(args.map(String).join(" "))
  vi.spyOn(console, "warn").mockImplementation(record)
  vi.spyOn(console, "error").mockImplementation(record)
})

afterEach(() => {
  mounted?.unmount()
  mounted = undefined
  model?.dispose()
  model = undefined
  vi.restoreAllMocks()
  expect(reports).toEqual([])
})

type Voice = NonNullable<ComposerModel["voice"]>

const createModel = (options: Pick<ComposerModelOptions, "voice" | "commandHint" | "silent"> & { accept?: boolean } = {}) =>
  (model = createComposerModel({
    clock: manualTime(),
    safeUrl: (url) => url,
    platform: "mac",
    send: () => (options.accept ? Promise.resolve<SendOutcome>({ status: "accepted" }) : new Promise<SendOutcome>(() => {})),
    suggest: (trigger) => (trigger.kind === "mention" ? rows(trigger.query) : []),
    ...(options.voice ? { voice: options.voice } : {}),
    ...(options.silent ? { silent: options.silent } : {}),
    ...(options.commandHint ? { commandHint: options.commandHint } : {}),
  }))

const setup = () => {
  const view = createModel()
  mounted = mount(() => <ComposerView model={view} placeholder="Message Ada" />)
  return view
}

const surface = () => mounted!.container.querySelector<HTMLElement>("[aria-placeholder]")!
const button = (label: string) => mounted!.container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)
const sendButton = () => (button("Send") ?? button("Save"))!

describe("ComposerView", () => {
  it("hands the editor element to the surface and labels it", () => {
    setup()
    expect(surface().getAttribute("contenteditable")).not.toBeNull()
    expect(surface().getAttribute("aria-label")).toBe("Message Ada")
    expect(mounted!.container.textContent).toContain("Message Ada")
  })

  it("typing hides the placeholder and readies Send", () => {
    const view = setup()
    expect(sendButton().getAttribute("aria-disabled")).toBe("true")
    update(() => view.composer.insertText("hello"))
    expect(mounted!.container.querySelector('[aria-hidden="true"] span')?.textContent).not.toBe("Message Ada")
    expect(sendButton().getAttribute("aria-disabled")).toBe("false")
    // More typing changes nothing in the view's own DOM.
    mounted!.mutations()
    update(() => view.composer.insertText(" there"))
    expect(sendButton().getAttribute("aria-disabled")).toBe("false")
  })

  it("shows the autocomplete popup for a trigger with rows keyed by id, and moves the cursor", async () => {
    const view = setup()
    // The list opens while the editor has focus.
    update(() => surface().focus())
    update(() => view.composer.insertText("@a"))
    // The chunk is a dynamic import in the model: let it land.
    for (let i = 0; i < 20 && !mounted!.container.querySelector("[popover]:not([role=tooltip])"); i++) {
      await new Promise((resolve) => setTimeout(resolve, 0))
      update(() => {})
    }
    const popup = mounted!.container.querySelector("[popover]:not([role=tooltip])")
    expect(popup).not.toBeNull()
    const options = () => Array.from(popup!.querySelectorAll("[role=option]"))
    expect(options().map((option) => option.textContent)).toEqual(["Ada Lovelace", "Alan Turing", "Grace Hopper"])
    const first = options()[0]
    // Passive list: the editor points at the active row; the row shows it.
    expect(first?.className).toContain("rowActive")
    expect(surface().getAttribute("aria-activedescendant")).toBe(first?.id)

    update(() => view.autocomplete.handleKey("next"))
    expect(options()[0]).toBe(first)
    expect(options()[1]?.className).toContain("rowActive")
    expect(first?.className).not.toContain("rowActive")

    // A narrower query keeps the rows that remain.
    const alan = options()[1]
    update(() => view.composer.insertText("l"))
    expect(options().map((option) => option.textContent)).toEqual(["Alan Turing"])
    expect(options()[0]).toBe(alan)
  })

  it("says how to find Send as Silent, and shows that it is on also with nothing typed", () => {
    const on = signal(false)
    const view = createModel({ silent: { value: on, set: (value) => on.set(value) } })
    mounted = mount(() => <ComposerView model={view} trailing={<button type="button" aria-label="Emoji" />} />)
    expect(button("Sending silently")).toBeNull()
    update(() => view.composer.insertText("hello"))
    expect(mounted.container.textContent).toContain("Right-click for options")
    // As the context menu key and a long press on an iPhone do.
    update(() => sendButton().dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })))
    const item = [...mounted.container.ownerDocument.querySelectorAll<HTMLElement>("[role=menuitemcheckbox]")].find((each) => each.textContent?.includes("Send as Silent"))!
    update(() => item.click())
    expect(on.peek()).toBe(true)
    // Send has the crossed bell; without it, the bell stands alone and turns it off.
    expect(button("Send silently")).not.toBeNull()
    expect(button("Sending silently")).toBeNull()
    update(() => view.composer.undo())
    expect(button("Send silently")).toBeNull()
    update(() => button("Sending silently")!.click())
    expect(on.peek()).toBe(false)
    expect(button("Sending silently")).toBeNull()
  })

  it("shows what a command takes after it, and says so when it is missing", () => {
    const view = createModel({ commandHint: () => ({ text: "<work>", name: "work", required: true }) })
    mounted = mount(() => <ComposerView model={view} placeholder="Message Ada" />)
    const described = () =>
      (surface().getAttribute("aria-describedby") ?? "").split(" ").map((id) => mounted!.container.ownerDocument.getElementById(id)?.textContent).join("")
    const alerts = () => Array.from(mounted!.container.querySelectorAll("[role=alert]")).map((element) => element.textContent).join("")
    const drawn = () => Array.from(mounted!.container.querySelectorAll('[aria-hidden="true"] > [class*="hint"]')).map((element) => element.textContent)
    update(() => view.composer.insertText("/queue "))
    expect([drawn(), described(), alerts()]).toEqual([["/queue ", "work"], "Command argument: work", ""])
    // Not part of what is written.
    expect(surface().textContent).not.toContain("work")
    update(() => view.send())
    expect([drawn(), described(), alerts()]).toEqual([["/queue ", "work required"], "", "work is required"])
    update(() => view.composer.insertText("x"))
    expect([drawn(), described(), alerts()]).toEqual([[], "", ""])
  })

  it("keeps the caller's control at the end of the field until there is something to send", () => {
    const view = createModel()
    mounted = mount(() => <ComposerView model={view} trailing={<button type="button" aria-label="Emoji" />} />)
    const emoji = button("Emoji")!
    const away = () => emoji.parentElement!.className.includes("trailingAway")
    expect(button("Send")).toBeNull()
    expect(away()).toBe(false)
    update(() => view.composer.insertText("hello"))
    expect(button("Send")?.getAttribute("aria-disabled")).toBe("false")
    expect(away()).toBe(true)
    update(() => view.composer.undo())
    expect(button("Send")).toBeNull()
    expect(away()).toBe(false)
    expect(button("Emoji")).toBe(emoji)
  })

  it("Send pressed with the keyboard leaves the focus in the composer", async () => {
    const view = createModel({ accept: true })
    mounted = mount(() => <ComposerView model={view} trailing={<button type="button" aria-label="Emoji" />} />)
    update(() => view.composer.insertText("hello"))
    update(() => button("Send")!.focus())
    update(() => button("Send")!.click())
    await vi.waitFor(() => {
      update(() => {})
      expect(button("Send")).toBeNull()
    })
    expect(document.activeElement).toBe(surface())
  })

  it("the microphone stays beside the field, idle while something is written, and a recording takes the whole width", async () => {
    const state = signal<"idle" | "recording">("idle")
    const start = vi.fn(async () => state.set("recording"))
    const voice = {
      recorder: { state, elapsed: signal(2_400), level: signal(0) },
      error: signal(null),
      start,
      cancel: () => state.set("idle"),
      send: async () => true,
    } as unknown as Voice
    const view = createModel({ voice })
    mounted = mount(() => <ComposerView model={view} trailing={<button type="button" aria-label="Emoji" />} />)
    const editor = surface()
    const mic = () => button("Record Voice Message")
    expect(mic()?.disabled).toBe(false)
    update(() => view.composer.insertText("hello"))
    expect(mic()?.disabled).toBe(true)
    update(() => view.composer.undo())
    expect(mic()?.disabled).toBe(false)

    update(() => mic()!.click())
    expect(start).toHaveBeenCalledOnce()
    expect(mic()).toBeNull()
    expect(button("Send Voice Message")).not.toBeNull()
    expect(mounted.container.querySelector("[role=timer]")?.textContent).toBe("0:02")
    // The editor waits, out of sight, with its element and its model.
    expect(surface()).toBe(editor)
    expect(editor.parentElement?.className).toContain("away")
    await Promise.resolve()
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Recording a voice message")

    // Started with the mouse: the focus stayed in the editor, which is out of sight now.
    update(() => button("Cancel Recording")!.click())
    await Promise.resolve()
    expect(document.activeElement).toBe(editor)
    update(() => mic()!.click())
    await Promise.resolve()
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Recording a voice message")

    // Escape cancels wherever the focus is; an open dialog has it first.
    const escape = () => update(() => document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })))
    const dialog = document.createElement("dialog")
    dialog.setAttribute("open", "")
    document.body.append(dialog)
    escape()
    expect(state.peek()).toBe("recording")
    dialog.remove()
    escape()
    expect(state.peek()).toBe("idle")
    await Promise.resolve()
    update(() => mic()!.click())
    await Promise.resolve()

    // A browser gives focus to nothing that is out of sight.
    let drawn: boolean | undefined
    editor.addEventListener("focus", () => (drawn = !editor.parentElement?.className.includes("away")))
    update(() => button("Cancel Recording")!.click())
    await Promise.resolve()
    expect(mic()).not.toBeNull()
    expect(button("Send Voice Message")).toBeNull()
    expect(editor.parentElement?.className).not.toContain("away")
    expect(document.activeElement).toBe(editor)
    expect(drawn).toBe(true)
  })
})
