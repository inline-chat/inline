// @vitest-environment happy-dom
/**
 * The chat's rows over the message views: a row is created once and follows
 * its item in place (an edit, a group edge), as `TimelineView` renders it.
 */
import type { MessageRow } from "@inline/core-protocol"
import type { ChatID, MessageID, UserID } from "@inline/ids"
import { signal, ViewStore } from "@inline/reactive"
import { mount, update, type Mounted } from "@inline/reactive/solid/testing"
import type { MessageItem, TimelineItem } from "@inline/timeline"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createContentEnv } from "../content"
import { checkCalendarDay, createRenderItem } from "./ChatMessages"

// StyleX is compiled by the app's build, not by Vitest: a stand-in whose classes name the styles applied.

const chatId = "7" as ChatID
const row = (text: string): MessageRow => ({
  kind: "message",
  id: "7:1",
  chatId,
  messageId: "1" as MessageID,
  fromId: "2" as UserID,
  out: false,
  date: 1_700_000_000,
  text,
  state: "sent",
})
const messageItem = (text: string, lastInGroup = true): MessageItem => ({
  kind: "message",
  key: "m:7:1",
  row: row(text),
  dayKey: "2023-11-14",
  firstInGroup: true,
  startsDay: false,
  lastInGroup,
})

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

const renderItem = (extra: Pick<Partial<Parameters<typeof createRenderItem>[0]>, "content" | "translation" | "minimal"> = {}) =>
  createRenderItem({
    ...extra,
    store: new ViewStore(),
    timeZone: "UTC",
    isDM: true,
    parseAppLink: () => undefined,
    openDestination: () => {},
    openPerson: () => {},
  })

describe("createRenderItem", () => {
  it("creates a message row once and updates it in place when its item changes", () => {
    const item = signal<TimelineItem>(messageItem("Hello"))
    const render = renderItem()
    mounted = mount(() => render(() => item.get()))
    const element = mounted.container.querySelector("[data-message-row]")
    expect(element?.textContent).toContain("Hello")
    update(() => item.set(messageItem("Hello, edited")))
    expect(mounted.container.querySelector("[data-message-row]")).toBe(element)
    expect(element?.textContent).toContain("Hello, edited")
    update(() => item.set(messageItem("Hello, edited", false)))
    expect(mounted.container.querySelector("[data-message-row]")).toBe(element)
  })

  it("draws your own message without a bubble in the minimal style, nearer to a day row above it", () => {
    const item = signal<TimelineItem>({ ...messageItem("Hello"), row: { ...row("Hello"), out: true } })
    const render = renderItem({ minimal: { textWidth: 600 } })
    mounted = mount(() => render(() => item.get()))
    const classes = () => mounted!.container.querySelector("[data-message-row]")!.className.split(" ")
    expect(mounted.container.querySelector(".bubble, .outgoing")).toBeNull()
    expect(classes()).toContain("rowFirst")
    update(() => item.set({ ...messageItem("Hello"), startsDay: true }))
    expect(classes()).toContain("rowFirstOfDay")
  })

  const photo = (id: string) => ({ kind: "photo", photo: { id, sizes: [{ type: "f", width: 1200, height: 800 }] } })
  const album = (caption: string) =>
    [photo("1"), photo("2"), { kind: "document", document: { id: "5", fileName: "Brief.pdf", mimeType: "application/pdf", size: 2_048 } }].map(
      (item, index) => ({ ...row(index === 1 ? caption : ""), id: `7:${index}`, media: item }) as unknown as MessageRow,
    )

  it("draws an album as one message: its pictures, a card for each file and the caption", () => {
    const rows = album("From the offsite")
    const render = renderItem({ content: createContentEnv() })
    mounted = mount(() => render(() => ({ ...messageItem(""), row: rows[0]!, album: rows })))
    const { container } = mounted
    expect(container.querySelectorAll("[data-message-row]")).toHaveLength(1)
    expect(container.querySelectorAll("[role=group][aria-label*=photo] button, button[aria-label*=hoto]")).toHaveLength(2)
    expect(container.textContent).toContain("Brief.pdf")
    expect(container.textContent).toContain("From the offsite")
  })

  it("keeps the other pictures and files of an album whose caption is translated", () => {
    const rows = album("Vom Ausflug")
    const version = signal(0)
    const translationOf = (message: MessageRow) =>
      version.peek() > 0 && message.text === "Vom Ausflug" ? { text: "From the trip", entities: [] } : undefined
    const render = renderItem({ content: createContentEnv(), translation: { version, translationOf } as never })
    mounted = mount(() => render(() => ({ ...messageItem(""), row: rows[0]!, album: rows })))
    const drawn = () => [...mounted!.container.querySelectorAll("button")]
    const before = drawn()
    expect(before.length).toBeGreaterThan(2)
    update(() => version.set(1))
    expect(mounted.container.textContent).toContain("From the trip")
    expect(mounted.container.textContent).toContain("Brief.pdf")
    expect(drawn()).toEqual(before)
  })

  it("renders a day separator with its label", () => {
    const render = renderItem()
    mounted = mount(() => render(() => ({ kind: "day", key: "d:2023-11-14", dayKey: "2023-11-14", date: 1_700_000_000 })))
    expect(mounted.container.querySelector("[role=separator]")?.getAttribute("aria-label")).toBeTruthy()
  })

  it("relabels Today as Yesterday after midnight in an open chat", () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    try {
      vi.setSystemTime(new Date("2026-12-03T23:59:00Z"))
      // Its own time zone key: a formatter made now reads the faked clock.
      const render = createRenderItem({
        store: new ViewStore(),
        timeZone: "Etc/GMT",
        isDM: true,
        parseAppLink: () => undefined,
        openDestination: () => {},
        openPerson: () => {},
      })
      const date = Date.parse("2026-12-03T12:00:00Z") / 1000
      mounted = mount(() => render(() => ({ kind: "day", key: "d:2026-12-03", dayKey: "2026-12-03", date })))
      const label = () => mounted!.container.querySelector("[role=separator]")?.textContent
      expect(label()).toContain("Today")
      vi.setSystemTime(new Date("2026-12-04T00:01:00Z"))
      update(() => checkCalendarDay())
      expect(label()).toContain("Yesterday")
    } finally {
      vi.useRealTimers()
    }
  })
})
