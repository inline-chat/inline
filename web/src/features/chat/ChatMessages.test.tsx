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
import { PreviewUrls } from "../content/preview-urls"
import type { ChatContent } from "./chat-content"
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

const renderItem = (extra: Pick<Partial<Parameters<typeof createRenderItem>[0]>, "content" | "translation"> = {}) =>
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

  it("draws a file's card before the content chunk is here, its name cleaned", () => {
    const message = {
      ...row(""),
      media: { kind: "document", document: { id: "5", fileName: "invoice\u202Efdp.exe", mimeType: "application/pdf", size: 2_048 } },
    } as unknown as MessageRow
    const none = { get: () => undefined, peek: () => undefined }
    const content = { env: none, chunk: none, previews: new PreviewUrls() } as unknown as ChatContent
    const render = renderItem({ content })
    mounted = mount(() => render(() => ({ ...messageItem(""), row: message })))
    const element = mounted.container.querySelector("[data-message-row]")
    expect(element?.textContent).toContain("invoicefdp.exe")
    expect(element?.textContent).toContain("2 KB")
    expect(mounted.container.querySelector(".file .fileIcon")).not.toBeNull()
  })

  it("draws an album as one message: a box for its pictures and a card for each file, then the album's own views", () => {
    const photo = (id: string) => ({ kind: "photo", photo: { id, sizes: [{ type: "f", width: 1200, height: 800 }] } })
    const media = [photo("1"), photo("2"), { kind: "document", document: { id: "5", fileName: "Brief.pdf", size: 2_048 } }]
    const album = media.map((item, index) => ({ ...row(index === 1 ? "From the offsite" : ""), id: `7:${index}`, media: item }) as unknown as MessageRow)
    const env = signal<unknown>(undefined)
    const chunk = signal<unknown>(undefined)
    const render = renderItem({ content: { env, chunk, previews: new PreviewUrls() } as unknown as ChatContent })
    mounted = mount(() => render(() => ({ ...messageItem(""), row: album[0]!, album })))
    const { container } = mounted
    expect(container.querySelectorAll("[data-message-row]")).toHaveLength(1)
    expect([container.querySelectorAll(".media").length, container.querySelectorAll(".file").length]).toEqual([1, 1])
    expect(container.textContent).toContain("Brief.pdf")
    expect(container.textContent).toContain("From the offsite")

    const AlbumSlotView = (props: { rows: readonly MessageRow[]; slot: string }) => <i data-album={props.slot}>{props.rows.length}</i>
    update(() => {
      env.set({})
      chunk.set({ AlbumSlotView })
    })
    expect([...container.querySelectorAll("[data-album]")].map((view) => [view.getAttribute("data-album"), view.textContent])).toEqual([["picture", "3"], ["file", "3"]])
    expect(container.querySelector(".media, .file")).toBeNull()
  })

  it("keeps the other pictures and files of an album whose caption is translated", () => {
    const photo = (id: string) => ({ kind: "photo", photo: { id, sizes: [{ type: "f", width: 1200, height: 800 }] } })
    const media = [photo("1"), photo("2"), { kind: "document", document: { id: "5", fileName: "Brief.pdf", size: 2_048 } }]
    const album = media.map((item, index) => ({ ...row(index === 1 ? "Vom Ausflug" : ""), id: `7:${index}`, media: item }) as unknown as MessageRow)
    const views = {
      AlbumSlotView: (props: { rows: readonly MessageRow[]; slot: string }) => <i data-album={props.slot}>{props.rows.length}</i>,
      ContentSlotView: (props: { slot: string }) => <i data-single={props.slot} />,
    }
    const content = { env: signal({}), chunk: signal(views), previews: new PreviewUrls() } as unknown as ChatContent
    const version = signal(0)
    const translationOf = (message: MessageRow) =>
      version.peek() > 0 && message.text === "Vom Ausflug" ? { text: "From the trip", entities: [] } : undefined
    const render = renderItem({ content, translation: { version, translationOf } as never })
    mounted = mount(() => render(() => ({ ...messageItem(""), row: album[0]!, album })))
    const drawn = () => [...mounted!.container.querySelectorAll("[data-album], [data-single]")].map((view) => view.outerHTML)
    const before = drawn()
    expect(before).toEqual(['<i data-album="picture">3</i>', '<i data-album="file">3</i>'])
    update(() => version.set(1))
    expect(mounted.container.textContent).toContain("From the trip")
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
