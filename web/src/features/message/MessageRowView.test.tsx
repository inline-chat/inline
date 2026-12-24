// @vitest-environment happy-dom
import type { MessageRow, ReactionSummary } from "@inline/core-protocol"
import { highlightTextDocument } from "@inline/chat-ui"
import type { ChatID, MessageID, UserID } from "@inline/ids"
import { signal } from "@inline/reactive"
import { mount, update, type Mounted } from "@inline/reactive/solid/testing"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { PIN_ATTRIBUTE } from "../timeline/sticky-attributes"
import { slottedContent, type ContentPlan } from "./content-slots"
import type { FindRanges } from "./find"
import { type MessageRowContext, MessageRowSignalView } from "./MessageRowView"
import type { MessageTimes } from "./presentation"

// StyleX is compiled by the app's build, not by Vitest: a stand-in whose classes name the styles applied.

const chatId = "7" as ChatID
const message = (text: string, extra: Partial<MessageRow> = {}): MessageRow => ({
  kind: "message",
  id: "7:1",
  chatId,
  messageId: "1" as MessageID,
  fromId: "1" as UserID,
  out: false,
  date: 1_700_000_000,
  text,
  state: "sent",
  ...extra,
})
const reaction = (emoji: string, count: number, mine = false): ReactionSummary => ({ emoji, count, mine })
const times: MessageTimes = { time: () => "12:00", tooltip: () => "" }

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
  vi.restoreAllMocks()
  // No untracked-read or other reports from Solid.
  expect(reports).toEqual([])
})

const rowElement = () => mounted!.container.querySelector("[data-message-row]")
const paragraph = () => mounted!.container.querySelector("[data-message-bubble] p, [data-message-bubble] [data-kind='paragraph']")

describe("MessageRowSignalView", () => {
  it("renders nothing while the row is missing, then the row once it is there", () => {
    const row = signal<MessageRow | undefined>(undefined)
    const context: MessageRowContext = { times, isDM: true, handlers: {} }
    mounted = mount(() => <MessageRowSignalView row={row} firstInGroup lastInGroup context={context} />)
    expect(rowElement()).toBeNull()
    update(() => row.set(message("Hello")))
    expect(rowElement()?.textContent).toContain("Hello")
  })

  it("updates a row in place: a reaction keeps the row and its text, and adds a chip", () => {
    const row = signal<MessageRow | undefined>(message("Hello"))
    const context: MessageRowContext = { times, isDM: true, handlers: {} }
    mounted = mount(() => <MessageRowSignalView row={row} firstInGroup lastInGroup context={context} />)
    const element = rowElement()
    const text = paragraph()
    expect(text?.textContent).toBe("Hello")
    mounted.mutations()

    update(() => row.set(message("Hello", { reactions: [reaction("👍", 2, true)] })))
    expect(rowElement()).toBe(element)
    expect(paragraph()).toBe(text)
    const chip = mounted.container.querySelector("[role=group][aria-label=Reactions] button")
    expect(chip?.getAttribute("aria-pressed")).toBe("true")
    expect(chip?.textContent).toBe("👍2")

    // A count change keeps the chip (keyed by emoji) and changes its text.
    update(() => row.set(message("Hello", { reactions: [reaction("👍", 3, true)] })))
    expect(mounted.container.querySelector("[role=group][aria-label=Reactions] button")).toBe(chip)
    expect(chip?.textContent).toBe("👍3")
  })

  it("opens the sender from their name, a button, and from their avatar", () => {
    const sender = { userId: "2" as UserID, name: "Dena", fullName: "Dena Lee", seed: "2", color: "#c00" }
    const opened: string[] = []
    const view = (handlers: MessageRowContext["handlers"]) =>
      mount(() => (
        <MessageRowSignalView row={signal<MessageRow | undefined>(message("Hello"))} firstInGroup lastInGroup sender={sender} context={{ times, isDM: false, handlers }} />
      ))
    mounted = view({ onSenderClick: (id) => opened.push(id) })
    const name = () => [...mounted!.container.querySelectorAll("button")].find((button) => button.textContent === "Dena")
    name()?.click()
    mounted.container.querySelector<HTMLElement>(`[${PIN_ATTRIBUTE}] *`)?.click()
    expect(opened).toEqual(["2", "2"])
    // Nowhere to go: the name is only a name.
    mounted.unmount()
    mounted = view({})
    expect(name()?.disabled).toBe(true)
  })

  it("an equal row changes nothing in the DOM", () => {
    const row = signal<MessageRow | undefined>(message("Hello", { reactions: [reaction("👍", 1)] }))
    const context: MessageRowContext = { times, isDM: true, handlers: {} }
    mounted = mount(() => <MessageRowSignalView row={row} firstInGroup lastInGroup context={context} />)
    mounted.mutations()
    update(() => row.set({ ...row.peek()! }))
    expect(mounted.mutations()).toBe(0)
  })

  it("marks find ranges from the row's signal and drops them again", () => {
    const row = signal<MessageRow | undefined>(message("Hello world"))
    const ranges = signal<FindRanges | undefined>(undefined)
    const context: MessageRowContext = { times, isDM: true, handlers: {}, highlightRangesFor: () => ranges, highlightText: () => highlightTextDocument }
    mounted = mount(() => <MessageRowSignalView row={row} firstInGroup lastInGroup context={context} />)
    const element = rowElement()
    expect(mounted.container.querySelector("mark")).toBeNull()
    update(() => ranges.set([[6, 11]] as unknown as FindRanges))
    expect(mounted.container.querySelector("mark")?.textContent).toBe("world")
    expect(rowElement()).toBe(element)
    update(() => ranges.set(undefined))
    expect(mounted.container.querySelector("mark")).toBeNull()
  })

  it("renders content slots, and rebuilds a slot only when its input changes", () => {
    const plan: ContentPlan = { above: true, below: true, outside: false, replacesText: false, noBubble: false }
    const renders: string[] = []
    const content = slottedContent(
      (_message, slot) => {
        renders.push(slot)
        return <span data-slot={slot}>{slot}</span>
      },
      () => plan,
    )
    const row = signal<MessageRow | undefined>(message("Hello"))
    const ranges = signal<FindRanges | undefined>(undefined)
    const context: MessageRowContext = { times, isDM: true, handlers: {}, content, highlightRangesFor: () => ranges, highlightText: () => highlightTextDocument }
    mounted = mount(() => <MessageRowSignalView row={row} firstInGroup lastInGroup context={context} />)
    expect(mounted.container.querySelector("[data-slot=above]")).not.toBeNull()
    expect(mounted.container.querySelector("[data-slot=below]")).not.toBeNull()
    expect(renders.sort()).toEqual(["above", "below"])
    renders.length = 0
    // Find ranges go to the row's text here (the content does not replace it): no slot is rebuilt.
    update(() => ranges.set([[0, 5]] as unknown as FindRanges))
    expect(renders).toEqual([])
    // A new copy of the message (a reaction) keeps the slots; their content reads the current message.
    const slot = mounted.container.querySelector("[data-slot=above]")
    update(() => row.set(message("Hello", { reactions: [reaction("🎉", 1)] })))
    expect(renders).toEqual([])
    expect(mounted.container.querySelector("[data-slot=above]")).toBe(slot)
  })

  it("hands a slot the current message", () => {
    const plan: ContentPlan = { above: true, below: false, outside: false, replacesText: false, noBubble: false }
    const content = slottedContent(
      (current) => <span data-slot="above">{current().text}</span>,
      () => plan,
    )
    const row = signal<MessageRow | undefined>(message("Hello"))
    const context: MessageRowContext = { times, isDM: true, handlers: {}, content }
    mounted = mount(() => <MessageRowSignalView row={row} firstInGroup lastInGroup context={context} />)
    update(() => row.set(message("Hello again")))
    expect(mounted.container.querySelector("[data-slot=above]")!.textContent).toBe("Hello again")
  })

  it("calls the reply and reaction handlers with the row's current values", () => {
    const clicks: string[] = []
    const row = signal<MessageRow | undefined>(
      message("Hi", { replyToMessageId: "9" as MessageID, reactions: [reaction("🎉", 1)] }),
    )
    const context: MessageRowContext = {
      times,
      isDM: true,
      handlers: {
        onReplyClick: (rowId, messageId) => clicks.push(`reply ${rowId} ${messageId}`),
        onReactionClick: (rowId, r) => clicks.push(`react ${rowId} ${r.emoji} ${r.count}`),
      },
    }
    mounted = mount(() => <MessageRowSignalView row={row} firstInGroup lastInGroup context={context} />)
    update(() => row.set(message("Hi", { replyToMessageId: "9" as MessageID, reactions: [reaction("🎉", 4)] })))
    const reply = mounted.container.querySelector<HTMLButtonElement>("[data-message-bubble] > button")
    reply?.click()
    mounted.container.querySelector<HTMLButtonElement>("[aria-label=Reactions] button")?.click()
    expect(clicks).toEqual(["reply 7:1 9", "react 7:1 🎉 4"])
  })
})
