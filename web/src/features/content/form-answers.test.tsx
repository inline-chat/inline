// @vitest-environment happy-dom
/** What is typed in a form outlives its view: another chat, a row scrolled away, an update while streaming. */
import type { ContentBlock, MessageRow } from "@inline/core-protocol"
import type { ChatID, MessageID, UserID } from "@inline/ids"
import { signal } from "@inline/reactive"
import { mount, type Mounted, update } from "@inline/reactive/solid/testing"
import { afterEach, describe, expect, it } from "vitest"
import { createContentEnv } from "./env"
import { FormAnswers } from "./form-answers"
import { MessageContent } from "./MessageContent"

let mounted: Mounted | undefined
afterEach(() => {
  mounted?.unmount()
  mounted = undefined
})

const text = "Plan\nReason\nToken\nColor\nred\nblue\n"
const range = (part: string) => ({ offset: text.indexOf(part), length: part.length })
type Form = Extract<ContentBlock, { kind: "form" }>
const reason: Form["fields"][number] = { fieldId: "reason", label: range("Reason"), required: false, input: { kind: "text", style: "multiline", defaultValue: "None" } }
const token: Form["fields"][number] = { fieldId: "token", label: range("Token"), required: false, input: { kind: "text", style: "secret" } }
const color: Form["fields"][number] = {
  fieldId: "color",
  label: range("Color"),
  required: false,
  input: {
    kind: "select",
    multiple: false,
    allowOther: true,
    defaultOptionIds: [],
    options: ["red", "blue"].map((id) => ({ optionId: id, label: range(id), recommended: false })),
  },
}
const row = (fields: Form["fields"], extra: { closed?: boolean; before?: ContentBlock[] } = {}): MessageRow => ({
  kind: "message",
  id: "7:1",
  chatId: "7" as ChatID,
  messageId: "1" as MessageID,
  fromId: "9" as UserID,
  out: false,
  date: 1,
  text,
  blocks: [...(extra.before ?? []), { kind: "form", formId: "f", fields, closed: extra.closed ?? false }],
  state: "sent",
})
const settle = () => new Promise((resolve) => setTimeout(resolve))

const open = (fields: Form["fields"], gone = () => false) => {
  const sends: { resolve: () => void; reject: (error: Error) => void }[] = []
  const forms = new FormAnswers(gone)
  const env = createContentEnv({
    forms,
    handlers: { onSubmitForm: () => new Promise<void>((resolve, reject) => sends.push({ resolve, reject })) },
  })
  const message = signal(row(fields))
  const show = () => (mounted = mount(() => <MessageContent message={message.get()} env={env} />))
  const hide = () => {
    mounted?.unmount()
    mounted = undefined
  }
  show()
  const all = <T extends HTMLElement>(selector: string) => [...mounted!.container.querySelectorAll<T>(selector)]
  const type = (selector: string, value: string) =>
    update(() => {
      const field = all<HTMLInputElement>(selector)[0]!
      field.value = value
      field.dispatchEvent(new Event("input", { bubbles: true }))
    })
  const value = (selector: string) => all<HTMLInputElement>(selector)[0]?.value
  const set = (next: MessageRow) => update(() => message.set(next))
  const send = () => update(() => all("form")[0]!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })))
  const button = () => all<HTMLButtonElement>("button[type=submit]")[0]!
  return { forms, sends, show, hide, type, value, set, send, button, all }
}

describe("answers in a form", () => {
  it("are there when the message comes back, own answer and secret too", () => {
    const s = open([reason, token, color])
    expect(s.forms.unsaved).toBe(false)
    s.type("textarea", "Fixes sign-in")
    s.type("input[type=password]", "s3cret")
    s.type("input[aria-label='Your answer']", "teal")
    s.hide()
    expect(s.forms.unsaved).toBe(true)
    s.show()
    expect([s.value("textarea"), s.value("input[type=password]"), s.value("input[aria-label='Your answer']")]).toEqual(["Fixes sign-in", "s3cret", "teal"])
    expect(s.all<HTMLInputElement>("input[type=radio]").map((radio) => radio.checked)).toEqual([false, false, true])
  })

  it("stay when the message grows above and inside the form, whose new fields come with their defaults", () => {
    const s = open([token])
    s.type("input[type=password]", "s3cret")
    s.set(row([token, reason, color], { before: [{ kind: "paragraph", text: range("Plan") }] }))
    expect([s.value("textarea"), s.value("input[type=password]")]).toEqual(["None", "s3cret"])
  })

  it("go when sent, except that the form still says so", async () => {
    const s = open([reason, token])
    s.type("textarea", "Fixes sign-in")
    s.type("input[type=password]", "s3cret")
    s.send()
    // Away before the answer: the send goes on, and counts until it is done.
    s.hide()
    expect(s.forms.unsaved).toBe(true)
    s.sends[0]!.resolve()
    await settle()
    expect(s.forms.unsaved).toBe(false)
    s.show()
    expect([s.button().textContent, s.button().disabled]).toEqual(["Sent", true])
    expect([s.value("textarea"), s.value("input[type=password]")]).toEqual(["Fixes sign-in", ""])
    // The bot closes the form with what it got.
    s.set(row([{ ...reason, input: { kind: "text", style: "multiline", defaultValue: "Fixes sign-in." } }, token], { closed: true }))
    expect([s.button().textContent, s.value("textarea")]).toEqual(["Answered", "Fixes sign-in."])
  })

  it("stay for another try when the send failed meanwhile", async () => {
    const s = open([reason])
    s.type("textarea", "Fixes sign-in")
    s.send()
    s.hide()
    s.sends[0]!.reject(new Error("offline"))
    await settle()
    expect(s.forms.unsaved).toBe(true)
    s.show()
    expect([s.value("textarea"), s.button().disabled]).toEqual(["Fixes sign-in", false])
    expect(s.all("[role=alert]")[0]?.textContent).toContain("Try again")
  })

  it("go when the form is closed or its message is gone, and typing the default back leaves nothing to lose", () => {
    const s = open([reason])
    s.type("textarea", "Mine")
    expect(s.forms.unsaved).toBe(true)
    s.type("textarea", "None")
    expect(s.forms.unsaved).toBe(false)
    s.type("textarea", "Mine")
    s.set(row([reason], { closed: true }))
    expect([s.forms.unsaved, s.value("textarea")]).toEqual([false, "None"])
    s.hide()

    let deleted = false
    const t = open([reason], () => deleted)
    t.type("textarea", "Mine")
    deleted = true
    t.hide()
    deleted = false
    t.show()
    expect(t.value("textarea")).toBe("None")
  })
})
