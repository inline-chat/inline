import type { SendRequest } from "@inline/composer"
import { messageId } from "@inline/ids"
import { manualTime, signal } from "@inline/reactive"
import { afterEach, describe, expect, it } from "vitest"
import { commandHint, leadingCommand } from "./command-hint"
import { createComposerModel, type ComposerModel, type ComposerModelOptions } from "./model"

/** The rules of the Mac's `ComposeCommandArgsHint` and `ComposeLeadingCommand`, and what the composer does with them. */

const hints: Record<string, string | undefined> = { draft: "[what about]", queue: "<instruction>", todo: undefined }

let model: ComposerModel | undefined
afterEach(() => {
  model?.dispose()
  model = undefined
})

const setup = (overrides: Partial<ComposerModelOptions> = {}) => {
  const sent: SendRequest[] = []
  model?.dispose()
  model = createComposerModel({
    clock: manualTime(),
    safeUrl: () => null,
    platform: "mac",
    send: (request) => {
      sent.push(request)
      return { status: "accepted" }
    },
    suggest: (trigger) =>
      trigger.kind !== "command"
        ? []
        : Object.keys(hints)
            .filter((name) => name.startsWith(trigger.query))
            .map((name) => ({ id: name, title: name, item: { kind: "command", text: `/${name}` }, sendsAtOnce: hints[name] === undefined })),
    commandHint: (name) => commandHint(hints[name]),
    ...overrides,
  })
  // Focus is the surface's; the list opens only with it.
  ;(model.focused as unknown as { set(value: boolean): void }).set(true)
  return { model, sent }
}

const press = (key: string) =>
  model!.composer.handleKeyDown({ key, shiftKey: false, altKey: false, ctrlKey: false, metaKey: false })
const texts = (sent: SendRequest[]) => sent.map((request) => request.text)

describe("what a command takes", () => {
  it("is required when it starts with <, and one name loses its brackets", () => {
    expect(commandHint(undefined)).toBeUndefined()
    expect(commandHint("  \n")).toBeUndefined()
    expect(commandHint(" <instruction> ")).toEqual({ text: "<instruction>", name: "instruction", required: true })
    expect(commandHint("[model]")).toEqual({ text: "[model]", name: "model", required: false })
    expect(commandHint("[model]  [--provider name]")).toMatchObject({ name: "[model] [--provider name]", required: false })
  })

  it("is read from the command the text starts with", () => {
    expect(leadingCommand("  /Queue@Claude  ship it \n")).toMatchObject({ name: "queue", bot: "claude", argument: "ship it" })
    expect(leadingCommand("/queue")).toMatchObject({ name: "queue", argument: "", ended: false })
    expect(leadingCommand("/queue ")).toMatchObject({ argument: "", ended: true })
    expect([leadingCommand("hello /queue"), leadingCommand("/"), leadingCommand("/@bot")]).toEqual([null, null, null])
  })
})

describe("choosing a command", () => {
  it("sends one that takes nothing more", () => {
    const { model, sent } = setup()
    model.composer.insertText("/to")
    press("Enter")
    expect(texts(sent)).toEqual(["/todo"])
    expect(sent[0]!.entities).toEqual([{ type: "botCommand", offset: 0, length: 5 }])
    expect(model.composer.doc.peek().text).toBe("")
  })

  it("also with a click, while Tab only writes it", () => {
    const { model, sent } = setup()
    model.composer.insertText("/to")
    press("Tab")
    expect(model.composer.doc.peek().text).toBe("/todo ")
    expect(sent).toEqual([])
    const clicked = setup()
    clicked.model.composer.insertText("/")
    clicked.model.autocomplete.accept("todo")
    expect(texts(clicked.sent)).toEqual(["/todo"])
  })

  it("never saves an edit", () => {
    const { model, sent } = setup()
    model.composer.startEdit({ messageId: messageId("5") }, { text: "/to" })
    press("Enter")
    expect(model.composer.doc.peek().text).toBe("/todo ")
    expect(sent).toEqual([])
  })

  it("writes one that takes something and shows what, until something is typed", () => {
    const { model, sent } = setup()
    model.composer.insertText("/dr")
    expect(model.hint.peek()).toBeNull()
    press("Enter")
    expect(sent).toEqual([])
    expect(model.composer.doc.peek().text).toBe("/draft ")
    expect(model.hint.peek()).toEqual({ after: "/draft ", name: "what about", missing: false })
    model.composer.insertText("t")
    expect(model.hint.peek()).toBeNull()
  })

  it("shows it for a restored draft once the commands are known", () => {
    const known = signal(false)
    const { model } = setup({
      initial: { text: "/draft ", revision: 1 },
      commandHint: () => (known.get() ? commandHint("[what about]") : undefined),
    })
    expect(model.hint.get()).toBeNull()
    known.set(true)
    expect(model.hint.get()).toMatchObject({ name: "what about" })
  })
})

describe("sending a command that needs something", () => {
  it("keeps it and says what is missing until the text changes", () => {
    const { model, sent } = setup()
    model.composer.insertText("/queue ")
    press("Enter")
    expect(sent).toEqual([])
    expect(model.composer.doc.peek().text).toBe("/queue ")
    expect(model.hint.peek()).toEqual({ after: "/queue ", name: "instruction", missing: true })
    model.composer.insertText(" ")
    expect(model.hint.peek()).toEqual({ after: "/queue  ", name: "instruction", missing: false })
    model.composer.insertText("s")
    expect(model.hint.peek()).toBeNull()
    model.composer.insertText("hip")
    model.send()
    expect(texts(sent)).toEqual(["/queue  ship"])
  })

  it("saves an edit to it as it stands", () => {
    const { model, sent } = setup()
    model.composer.startEdit({ messageId: messageId("5") }, { text: "/que" })
    model.composer.insertText("ue")
    model.send()
    expect(sent.map(({ kind, text }) => [kind, text])).toEqual([["edit", "/queue"]])
  })

  it("also without the space, and sends what is optional or comes with a file", () => {
    const draft = (text: string, options: Partial<ComposerModelOptions> = {}) => setup({ initial: { text, revision: 1 }, ...options })
    const required = draft("/queue")
    required.model.send()
    expect(required.sent).toEqual([])
    expect(required.model.hint.peek()).toEqual({ after: "/queue ", name: "instruction", missing: true })
    const optional = draft("/draft ")
    optional.model.send()
    expect(texts(optional.sent)).toEqual(["/draft"])
    const withFile = draft("/queue", { hasAttachments: signal(true) })
    withFile.model.send()
    expect(texts(withFile.sent)).toEqual(["/queue"])
  })
})
