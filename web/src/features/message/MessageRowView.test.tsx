// @vitest-environment happy-dom
import type { MessageRow, ReactionSummary } from "@inline/core-protocol"
import type { ChatID, MessageID, UserID } from "@inline/ids"
import { signal } from "@inline/reactive"
import { mount, update, type Mounted } from "@inline/reactive/solid/testing"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { PIN_ATTRIBUTE } from "../timeline/sticky-attributes"
import { slottedContent, type ContentPlan } from "./content-slots"
import { MessageActionsController } from "./actions"
import type { FindRanges } from "./find"
import { type MessageRowContext, MessageRowSignalView } from "./MessageRowView"
import { type MessageTimes, presentVia } from "./presentation"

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
const noContent: ContentPlan = { forward: false, picture: false, file: false, blocks: false, below: false, outside: false, sticker: false, noBubble: false }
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
  it("leaves room under a voice message for its speed, also over a caption", () => {
    const voice = (text: string) =>
      message(text, { media: { kind: "voice", voice: { id: "6", duration: 12, size: 1, mimeType: "audio/ogg" } as never } })
    const row = signal<MessageRow | undefined>(voice(""))
    const content = slottedContent((_message, slot) => <span data-slot={slot} />)
    mounted = mount(() => <MessageRowSignalView row={row} firstInGroup lastInGroup context={{ times, isDM: true, handlers: {}, content }} />)
    const slot = () => mounted!.container.querySelector("[data-slot=file]")!.parentElement!.className
    const room = slot()
    update(() => row.set(voice("About the invoices")))
    expect(slot()).toBe(room)
  })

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

    // A count change keeps the chip (keyed by emoji) and changes its text; the old number is on its way out beside it.
    update(() => row.set(message("Hello", { reactions: [reaction("👍", 3, true)] })))
    expect(mounted.container.querySelector("[role=group][aria-label=Reactions] button")).toBe(chip)
    expect(chip?.querySelector("[data-reaction-count]")?.textContent).toBe("3")
    expect([...(chip?.querySelectorAll("[inert]") ?? [])].map((it) => it.textContent)).toEqual(["2"])
  })

  it("shows who acked after the time: a button that says who, gone when nobody does", () => {
    const row = signal<MessageRow | undefined>(message("Hello"))
    const clicked: string[] = []
    const people: Record<string, string> = { 2: "Ada", 3: "Lin" }
    const context: MessageRowContext = {
      times,
      isDM: true,
      viewerId: "1",
      handlers: { onAckClick: (rowId) => clicked.push(rowId) },
      personFor: (userId) => ({ userId, name: people[userId]!, fullName: people[userId]!, seed: userId, color: "#c00" }),
    }
    mounted = mount(() => <MessageRowSignalView row={row} firstInGroup lastInGroup context={context} />)
    const pill = () => mounted!.container.querySelector<HTMLButtonElement>("[data-ack-pill]")
    const text = paragraph()
    expect(pill()).toBeNull()

    update(() => row.set(message("Hello", { acks: { mine: false, userIds: ["2", "3"] as UserID[] } })))
    expect(pill()?.getAttribute("aria-label")).toBe("Ack by Ada and Lin")
    expect(pill()?.getAttribute("aria-pressed")).toBe("false")
    expect(pill()?.querySelectorAll("[data-ack-face]").length).toBe(2)
    expect(paragraph()).toBe(text)
    const drawn = pill()

    // More people: a number, in the same pill.
    update(() => row.set(message("Hello", { acks: { mine: true, userIds: ["1", "2", "3", "4"] as UserID[] } })))
    expect(pill()).toBe(drawn)
    expect(pill()?.textContent).toBe("4")
    expect(pill()?.getAttribute("aria-pressed")).toBe("true")
    pill()?.click()
    expect(clicked).toEqual([message("Hello").id])

    update(() => row.set(message("Hello")))
    expect(pill()).toBeNull()
  })

  it("says Failed where the time stands when a message was not sent, and the time again once it is", () => {
    const row = signal<MessageRow | undefined>(message("Hello", { out: true, state: "failed" }))
    mounted = mount(() => <MessageRowSignalView row={row} firstInGroup lastInGroup context={{ times, isDM: true, handlers: {} }} />)
    const said = () => rowElement()!.textContent!.replace("Hello", "")
    const state = () => mounted!.container.querySelector("[data-glyph]")?.getAttribute("aria-label")
    expect([said(), state()]).toEqual(["Failed", "Failed to send"])
    update(() => row.set(message("Hello", { out: true, state: "sent" })))
    expect([said(), state()]).toEqual(["12:00", "Sent"])
  })

  it("says when it was edited over the word, and the new time after another edit", () => {
    const row = signal<MessageRow | undefined>(message("Hello"))
    const context: MessageRowContext = { times: { ...times, tooltip: (seconds) => `day ${seconds}` }, isDM: true, handlers: {} }
    mounted = mount(() => <MessageRowSignalView row={row} firstInGroup lastInGroup context={context} />)
    const word = () => Array.from(rowElement()!.querySelectorAll("span")).find((span) => span.textContent === "edited" && !span.children.length)
    expect(word()).toBeUndefined()
    const title = () => {
      word()!.dispatchEvent(new PointerEvent("pointerenter"))
      return word()!.title
    }
    update(() => row.set(message("Hello", { editDate: 10 })))
    expect(title()).toBe("Edited day 10")
    update(() => row.set(message("Hello!", { editDate: 20 })))
    expect(title()).toBe("Edited day 20")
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

  it("shows the hover buttons beside the bubble, on its inner side, while the row is active", () => {
    const actions = new MessageActionsController({ actionsFor: () => [{ id: "react", label: "Add Reaction", icon: "react", quick: true, enabled: true, run: () => {} }] })
    const place = (row: Partial<MessageRow>, isDM: boolean) => {
      mounted?.unmount()
      mounted = mount(() => <MessageRowSignalView row={signal<MessageRow | undefined>(message("Hello", row))} firstInGroup lastInGroup context={{ times, isDM, handlers: {}, actions }} />)
      const bar = () => mounted!.container.querySelector("[data-message-bubble] [role=toolbar]")
      expect(bar()).toBeNull()
      update(() => actions.setHovered("7:1"))
      expect([...bar()!.querySelectorAll("button")].map((button) => button.getAttribute("aria-label"))).toEqual(["Add Reaction", "More Actions"])
      const side = [...bar()!.parentElement!.classList].at(-1)
      update(() => actions.setHovered(null))
      expect(bar()).toBeNull()
      return side
    }
    expect(place({}, true)).toBe("afterBubble")
    // An avatar stands before the bubble.
    expect(place({}, false)).toBe("afterBubbleInset")
    expect(place({ out: true }, false)).toBe("beforeBubble")
    actions.dispose()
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
    const context: MessageRowContext = { times, isDM: true, handlers: {}, highlightRangesFor: () => ranges }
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
    const plan: ContentPlan = { ...noContent, file: true, below: true }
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
    const context: MessageRowContext = { times, isDM: true, handlers: {}, content, highlightRangesFor: () => ranges }
    mounted = mount(() => <MessageRowSignalView row={row} firstInGroup lastInGroup context={context} />)
    expect(mounted.container.querySelector("[data-slot=file]")).not.toBeNull()
    expect(mounted.container.querySelector("[data-slot=below]")).not.toBeNull()
    expect(renders.sort()).toEqual(["below", "file"])
    renders.length = 0
    // Find ranges go to the row's text here (the content does not replace it): no slot is rebuilt.
    update(() => ranges.set([[0, 5]] as unknown as FindRanges))
    expect(renders).toEqual([])
    // A new copy of the message (a reaction) keeps the slots; their content reads the current message.
    const slot = mounted.container.querySelector("[data-slot=file]")
    update(() => row.set(message("Hello", { reactions: [reaction("🎉", 1)] })))
    expect(renders).toEqual([])
    expect(mounted.container.querySelector("[data-slot=file]")).toBe(slot)
  })

  it("a new copy of the message leaves its blocks as they are: a form in them keeps what was typed", () => {
    const plan: ContentPlan = { ...noContent, blocks: true }
    const content = slottedContent((_message, slot) => <input data-slot={slot} />, () => plan)
    const row = signal<MessageRow | undefined>(message("Hello"))
    const context: MessageRowContext = { times, isDM: true, handlers: {}, content, highlightRangesFor: () => signal(undefined) }
    mounted = mount(() => <MessageRowSignalView row={row} firstInGroup lastInGroup context={context} />)
    const field = mounted.container.querySelector("input")!
    field.value = "Watch the invoices"
    update(() => row.set(message("Hello", { reactions: [reaction("🎉", 1)] })))
    expect(mounted.container.querySelector("input")).toBe(field)
  })

  it("a picture alone has the time on it and its reactions under the bubble; words bring both into the bubble", () => {
    const plan: ContentPlan = { ...noContent, picture: true }
    const content = slottedContent((_message, slot) => <span data-slot={slot} />, () => plan)
    const reactions = [reaction("🎉", 1)]
    const row = signal<MessageRow | undefined>(message("", { reactions }))
    mounted = mount(() => <MessageRowSignalView row={row} firstInGroup lastInGroup context={{ times, isDM: true, handlers: {}, content }} />)
    const { container } = mounted
    const picture = container.querySelector("[data-slot=picture]")!
    const where = () => {
      const time = [...container.querySelectorAll("span")].filter((span) => span.childElementCount === 0 && span.textContent === "12:00")
      const chips = container.querySelector("[aria-label=Reactions]")!
      return {
        times: time.length,
        timeOnPicture: picture.parentElement!.contains(time[0]!),
        timeByReactions: chips.parentElement!.contains(time[0]!),
        reactionsInBubble: container.querySelector("[data-message-bubble]")!.contains(chips),
      }
    }
    expect(where()).toEqual({ times: 1, timeOnPicture: true, timeByReactions: false, reactionsInBubble: false })
    update(() => row.set(message("From the offsite", { reactions })))
    expect(container.querySelector("[data-slot=picture]")).toBe(picture)
    expect(where()).toEqual({ times: 1, timeOnPicture: false, timeByReactions: true, reactionsInBubble: true })
  })

  it("has the time beside one line of words, and under anything longer", () => {
    const timeIsUnder = (text: string, plan: ContentPlan | null = null) => {
      const content = slottedContent((_message, slot) => <span data-slot={slot} />, () => plan)
      const row = signal<MessageRow | undefined>(message(text))
      mounted?.unmount()
      mounted = mount(() => <MessageRowSignalView row={row} firstInGroup lastInGroup context={{ times, isDM: true, handlers: {}, content }} />)
      return mounted.container.querySelector(".body")!.classList.contains("bodyStacked")
    }
    expect(timeIsUnder("Hello")).toBe(false)
    expect(timeIsUnder("Hello\nthere")).toBe(true)
    // A link's preview, and a file without words.
    expect(timeIsUnder("https://inline.chat", { ...noContent, below: true })).toBe(true)
    expect(timeIsUnder("", { ...noContent, file: true })).toBe(true)
  })

  it("says before the time of a run's last message what sent it for its sender", () => {
    const via = presentVia({ kind: "app", app: "codex", name: "Codex" }, undefined, undefined)
    const said = (extra: Partial<MessageRow>, lastInGroup: boolean) => {
      const row = signal<MessageRow | undefined>(message("Done", extra))
      mounted?.unmount()
      mounted = mount(() => (
        <MessageRowSignalView row={row} firstInGroup={false} lastInGroup={lastInGroup} context={{ times, isDM: true, handlers: {} }} via={via} />
      ))
      return mounted.container.querySelector(".meta")!.textContent
    }
    expect(said({}, true)).toBe("Sent via Codex·12:00")
    expect(mounted!.container.querySelector(".meta .via")!.getAttribute("title")).toBe("The sender sent this using Codex, an AI agent.")
    expect(said({}, false)).toBe("12:00")
    // It was not sent at all.
    expect(said({ out: true, state: "failed" }, true)).toBe("Failed")
  })

  it("hands a slot the current message", () => {
    const plan: ContentPlan = { ...noContent, file: true }
    const content = slottedContent(
      (current) => <span data-slot="file">{current().text}</span>,
      () => plan,
    )
    const row = signal<MessageRow | undefined>(message("Hello"))
    const context: MessageRowContext = { times, isDM: true, handlers: {}, content }
    mounted = mount(() => <MessageRowSignalView row={row} firstInGroup lastInGroup context={context} />)
    update(() => row.set(message("Hello again")))
    expect(mounted.container.querySelector("[data-slot=file]")!.textContent).toBe("Hello again")
  })

  it("shows emoji large and without a bubble under the message they answer, on the sender's side", () => {
    const classes = (extra: Partial<MessageRow>, text = "👍") => {
      const row = signal<MessageRow | undefined>(message(text, { replyToMessageId: "9" as MessageID, ...extra }))
      mounted?.unmount()
      mounted = mount(() => <MessageRowSignalView row={row} firstInGroup lastInGroup context={{ times, isDM: true, handlers: {} }} />)
      const bubble = mounted.container.querySelector("[data-message-bubble]")!
      expect(bubble.querySelector(":scope > button")).not.toBeNull()
      return [bubble.className, bubble.querySelector(".body")!.className, bubble.querySelector("[aria-label=Reactions]")?.parentElement?.className ?? ""]
    }
    const timeOnChat = () => mounted!.container.querySelector("[class*=metaOnChat]")
    const [bubble, body] = classes({})
    expect(bubble).toContain("none")
    expect(body).toContain("sideStart")
    expect(timeOnChat()).not.toBeNull()
    const own = classes({ out: true, reactions: [reaction("🎉", 1)] })
    expect(own[0]).toContain("none")
    expect(own[1]).toContain("sideEnd")
    expect(own[2]).toContain("sideEnd")
    // The same when they answer nothing.
    mounted?.unmount()
    const alone = signal<MessageRow | undefined>(message("👍", { out: true, reactions: [reaction("🎉", 1)] }))
    mounted = mount(() => <MessageRowSignalView row={alone} firstInGroup lastInGroup context={{ times, isDM: true, handlers: {} }} />)
    expect(mounted.container.querySelector(".body")!.className).toContain("sideEnd")
    expect(mounted.container.querySelector("[aria-label=Reactions]")!.parentElement!.className).toContain("sideEnd")
    expect(timeOnChat()).not.toBeNull()
    // Words keep their bubble.
    expect(classes({}, "Hi 👍")[0]).toContain("incoming")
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
