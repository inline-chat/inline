// @vitest-environment happy-dom
/** Where keyboard focus is while a form is sent, and what its button says then. */
import type { ContentBlock, MessageRow } from "@inline/core-protocol"
import type { ChatID, MessageID, UserID } from "@inline/ids"
import { mount, type Mounted } from "@inline/reactive/solid/testing"
import { afterEach, describe, expect, it } from "vitest"
import { createContentEnv } from "./env"
import { MessageContent } from "./MessageContent"

let mounted: Mounted | undefined
afterEach(() => {
  mounted?.unmount()
  mounted = undefined
})

/** A form with two required fields, and the sends it made. */
const form = () => {
  const text = "Deploy\nRelease\nReason\n"
  const range = (part: string) => ({ offset: text.indexOf(part), length: part.length })
  const block: ContentBlock = {
    kind: "form",
    formId: "deploy",
    title: range("Deploy"),
    closed: false,
    submitLabel: "Deploy",
    fields: [
      { fieldId: "release", label: range("Release"), required: true, input: { kind: "text", style: "singleLine" } },
      { fieldId: "reason", label: range("Reason"), required: true, input: { kind: "text", style: "singleLine" } },
    ],
  }
  const message: MessageRow = {
    kind: "message",
    id: "7:1",
    chatId: "7" as ChatID,
    messageId: "1" as MessageID,
    fromId: "9" as UserID,
    out: false,
    date: 1,
    text,
    blocks: [block],
    state: "sent",
  }
  const sends: { resolve: () => void; reject: (error: Error) => void }[] = []
  const env = createContentEnv({
    handlers: { onSubmitForm: () => new Promise<void>((resolve, reject) => sends.push({ resolve, reject })) },
  })
  mounted = mount(() => <MessageContent message={message} env={env} />)
  const root = mounted.container
  const fields = [...root.querySelectorAll<HTMLInputElement>("input")]
  const button = root.querySelector<HTMLButtonElement>("button[type=submit]")!
  const type = (field: HTMLInputElement, value: string) => {
    field.focus()
    field.value = value
    field.dispatchEvent(new InputEvent("input", { bubbles: true }))
  }
  /** Enter in a field: the browser submits through the form's button and leaves focus where it is. */
  const enter = async () => {
    root.querySelector("form")!.requestSubmit(button)
    await settle()
  }
  return { fields, button, sends, type, enter }
}
const settle = () => new Promise((resolve) => setTimeout(resolve))

describe("sending a form with the keyboard", () => {
  it("moves focus to its button, which keeps it and says what became of the answers", async () => {
    const { fields, button, sends, type, enter } = form()
    type(fields[0]!, "v2")
    type(fields[1]!, "Fixes sign-in")
    await enter()
    expect(sends).toHaveLength(1)
    // Its field is switched off: focus there would fall to the page.
    expect(fields[1]!.disabled).toBe(true)
    expect(document.activeElement).toBe(button)
    // In the colour of the button's text: the usual gray is lost on its fill.
    expect(button.querySelector('[role="progressbar"]')?.className).toContain("spinnerInherit")
    expect([button.disabled, button.getAttribute("aria-disabled")]).toEqual([false, "true"])
    sends[0]!.resolve()
    await settle()
    expect(button.textContent).toBe("Sent")
    expect([button.disabled, button.getAttribute("aria-disabled")]).toEqual([false, "true"])
    // Pressed again, it does nothing.
    button.click()
    await settle()
    expect(sends).toHaveLength(1)
  })

  it("leaves focus in the field when an answer is missing", async () => {
    const { fields, sends, type, enter } = form()
    type(fields[0]!, "v2")
    await enter()
    expect(sends).toHaveLength(0)
    expect(document.activeElement).toBe(fields[0])
  })

  it("can be sent again from the same place when it failed", async () => {
    const { fields, button, sends, type, enter } = form()
    type(fields[0]!, "v2")
    type(fields[1]!, "Fixes sign-in")
    await enter()
    sends[0]!.reject(new Error("offline"))
    await settle()
    expect(document.activeElement).toBe(button)
    expect(button.getAttribute("aria-disabled")).toBeNull()
    button.click()
    await settle()
    expect(sends).toHaveLength(2)
  })
})
