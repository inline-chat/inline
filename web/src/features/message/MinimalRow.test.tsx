// @vitest-environment happy-dom
import type { ViaModel } from "@inline/chat-ui"
import type { AckSummary, MessageRow } from "@inline/core-protocol"
import type { ChatID, MessageID, UserID } from "@inline/ids"
import { signal } from "@inline/reactive"
import { mount, update, type Mounted } from "@inline/reactive/solid/testing"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { MessageActionsController } from "./actions"
import { ACK_PILL_ATTRIBUTE } from "./acks"
import { slottedContent } from "./content-slots"
import { type MessageRowContext, MessageRowSignalView } from "./MessageRowView"
import type { SenderPresentation } from "./presentation"

// StyleX is compiled by the app's build, not by Vitest: a stand-in whose classes name the styles applied.

const message = (extra: Partial<MessageRow> = {}): MessageRow => ({
  kind: "message",
  id: "7:1",
  chatId: "7" as ChatID,
  messageId: "1" as MessageID,
  fromId: "1" as UserID,
  out: true,
  date: 1_700_000_000,
  text: "Hello",
  state: "sent",
  ...extra,
})
const sender = { userId: "1", name: "Mia", fullName: "Mia Chen", seed: "1", color: "red" } as unknown as SenderPresentation
const base: MessageRowContext = { minimal: true, times: { time: () => "12:00", tooltip: () => "" }, isDM: true, handlers: {} }
const acks: AckSummary = { userIds: ["2" as UserID], mine: false }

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
  expect(reports).toEqual([])
})

type Place = { firstInGroup?: boolean; lastInGroup?: boolean; context?: MessageRowContext; via?: ViaModel }
const show = (first: MessageRow, place: Place = {}) => {
  mounted?.unmount()
  const row = signal<MessageRow | undefined>(first)
  mounted = mount(() => (
    <MessageRowSignalView
      row={row}
      firstInGroup={place.firstInGroup ?? true}
      lastInGroup={place.lastInGroup ?? true}
      context={place.context ?? base}
      sender={sender}
      {...(place.via ? { via: place.via } : {})}
    />
  ))
  return row
}
/** Elements with the style of this name. */
const styled = (name: string) => Array.from(mounted!.container.querySelectorAll("*")).filter((element) => element.classList.contains(name))
const words = (name: string) => styled(name).map((element) => element.textContent)
const glyph = () => mounted!.container.querySelector("[data-glyph]")?.getAttribute("data-glyph")
const ackPill = () => mounted!.container.querySelector(`[${ACK_PILL_ATTRIBUTE}]`)
const pill = () => mounted!.container.querySelector("[aria-pressed]")

describe("a message in the minimal style", () => {
  it("has a name, a time and an avatar over the first of a run, your own in a direct chat too, and no bubble", () => {
    show(message())
    expect(words("name")).toEqual(["Mia"])
    expect(words("time")).toEqual(["12:00"])
    expect(styled("gutter")[0]?.textContent).toBe("M")
    expect(mounted!.container.querySelector("[data-message-bubble]")?.className).not.toMatch(/bubble|outgoing/)
    expect(words("unseen")).toEqual(["Sent"])
  })

  it("keeps the time of a later message, and that it was edited and sent, for a screen reader alone", () => {
    show(message({ editDate: 1_700_000_100, out: false }), { firstInGroup: false })
    expect([...words("name"), ...words("time"), styled("gutter")[0]?.textContent]).toEqual([""])
    expect(words("unseen")).toEqual(["edited, 12:00"])
    show(message({ editDate: 1_700_000_100 }), { firstInGroup: false })
    expect(words("unseen")).toEqual(["edited, 12:00, Sent"])
    // The sign says it for one on its way, and the word in its place for one that failed.
    for (const state of ["sending", "failed"] as const) {
      show(message({ state }))
      expect(words("unseen")).toEqual([])
    }
  })

  it("says a message failed in place of its time, or in the avatar's column", () => {
    show(message({ state: "failed" }))
    expect(words("time")).toEqual(["Failed"])
    show(message({ state: "failed" }), { firstInGroup: false })
    expect(words("failedBefore")).toEqual(["Failed"])
    expect(glyph()).toBeUndefined()
  })

  it("shows a clock while it is sent, then a check, and neither under the pointer", () => {
    const active = signal(false)
    const actions = { isActive: () => active, actionsFor: () => [] } as unknown as MessageActionsController
    const row = show(message({ state: "sending" }), { context: { ...base, actions } })
    expect(glyph()).toBe("clock")
    expect(styled("signHidden")).toEqual([])
    update(() => active.set(true))
    expect(styled("signHidden")).toHaveLength(1)
    expect(styled("hover")).toHaveLength(1)
    update(() => row.set(message()))
    expect(glyph()).toBe("check")
    // One that was sent before.
    show(message())
    expect(glyph()).toBeUndefined()
  })

  it("keeps the sign it has when it is acked, before the ack and never under it", () => {
    const row = show(message({ state: "sending" }))
    update(() => row.set(message()))
    const check = mounted!.container.querySelector("[data-glyph]")
    update(() => row.set(message({ acks })))
    expect(mounted!.container.querySelector("[data-glyph]")).toBe(check)
    expect(check?.nextElementSibling).toBe(ackPill())
    expect(check?.classList.contains("signBeforeAck")).toBe(true)
  })

  it("marks an active row for what it raises and for the code headers in it", () => {
    const active = signal(false)
    show(message(), { context: { ...base, actions: { isActive: () => active, actionsFor: () => [] } as unknown as MessageActionsController } })
    const row = () => mounted!.container.querySelector("[data-message-row]")!
    expect([row().hasAttribute("data-active"), row().classList.contains("rowActive")]).toEqual([false, false])
    update(() => active.set(true))
    expect([row().hasAttribute("data-active"), row().classList.contains("rowActive")]).toEqual([true, true])
  })

  it("has its avatar held at the top of its run", () => {
    show(message())
    expect(mounted!.container.querySelector('[data-timeline-pin="top"]')?.textContent).toBe("M")
  })

  it("lets a reaction picker stand at the words of a message that takes the whole width", () => {
    show(message({ text: "שלום" }))
    const controller = new MessageActionsController({ actionsFor: () => [] })
    const detach = controller.list.attach(mounted!.container as HTMLElement)
    vi.spyOn(mounted!.container.querySelector("[data-message-bubble]")!, "getBoundingClientRect").mockReturnValue(new DOMRect(50, 100, 700, 60))
    vi.spyOn(Range.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(710, 102, 40, 18))
    expect(controller.reactionAnchor("7:1")).toEqual({ x: 710, y: 100, width: 40, height: 60 })
    detach()
    controller.dispose()
  })

  it("puts who acked it at the end of the last line, after the sign of an edit on its way", () => {
    show(message({ acks, editWaiting: true }))
    const line = styled("lineEndAck")[0]!
    expect(line.contains(pill())).toBe(true)
    expect(line.firstElementChild?.getAttribute("data-glyph")).toBe("clock")
  })

  it("gives who acked it a line of its own under right-to-left words, which start where it goes", () => {
    const row = show(message({ text: "مرحبا" }))
    expect(styled("contentFills")).toHaveLength(1)
    update(() => row.set(message({ text: "مرحبا", acks })))
    // The words did not move.
    expect(styled("contentFills")).toHaveLength(1)
    expect(styled("footer")[0]?.contains(pill())).toBe(true)
  })

  it("is as wide as its blocks ask for, so who acked it stands beside their last line", () => {
    const content = slottedContent((_message, slot) => <i class={slot} />)
    show(message({ acks, blocks: [{ kind: "paragraph", text: { offset: 0, length: 5 } }] as never }), { context: { ...base, content } })
    expect(styled("contentFills")).toEqual([])
    expect(styled("lineEndAck")[0]?.contains(ackPill())).toBe(true)
    expect(styled("footer")).toEqual([])
  })

  it("puts who acked it under a bot's buttons, never beside or over them", () => {
    const content = slottedContent((_message, slot) => <i class={slot} />)
    const actions = [[{ actionId: "a", text: "Go", style: "default", action: { kind: "callback" } }]] as never
    const reactions = [{ emoji: "👍", count: 1, mine: false }] as never
    const at = () => ["ackBesideReactions", "footer"].map((name) => ackPill()!.closest(`.${name}`) !== null)
    show(message({ acks, actions, reactions }), { context: { ...base, content } })
    expect(at()).toEqual([false, true])
    show(message({ acks, reactions }), { context: { ...base, content } })
    expect(at()).toEqual([true, false])
  })

  it("names what sent it under the last of a run, on the line of who acked it", () => {
    const via = { label: "Sent via Codex", tooltip: "" } as ViaModel
    show(message({ acks }), { via })
    expect(words("via")).toEqual(["Sent via Codex"])
    expect(styled("footer")[0]?.contains(pill())).toBe(true)
    show(message(), { via, lastInGroup: false })
    expect(styled("footer")).toEqual([])
  })
})
