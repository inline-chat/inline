// @vitest-environment happy-dom
/**
 * Render budgets for `MessageContent`: a fresh copy of the row (a reaction,
 * an unrelated patch) runs no component and changes no DOM; a changed part
 * updates that part alone. Media and lines only: text views are covered by
 * `MessageText`'s own tests.
 */
import type { ForwardHeader, MessageRow, PhotoInfo } from "@inline/core-protocol"
import type { ChatID, UserID } from "@inline/ids"
import { mount, update, type Mounted } from "@inline/reactive/solid/testing"
import { signal } from "@inline/reactive"
import { afterEach, describe, expect, it } from "vitest"
import { createContentEnv } from "./env"
import { MessageContent } from "./MessageContent"

// StyleX is compiled by the app's build, not by Vitest: a stand-in whose classes name the styles applied.

const photo: PhotoInfo = {
  id: "5" as never,
  sizes: [{ type: "d", width: 800, height: 600, cdnUrl: "https://cdn.example/d.jpg" }],
}

const forward: ForwardHeader = { fromUserId: "3" as UserID }

const thread = (count: number): MessageRow["replies"] => ({ kind: "reply", chatId: "77" as ChatID, count, hasUnread: false, recentUserIds: [] })

const row = (extra: Partial<MessageRow> = {}): MessageRow => ({
  kind: "message",
  id: "7:m1",
  chatId: "7" as ChatID,
  messageId: "1" as never,
  fromId: "9" as UserID,
  out: false,
  date: 1,
  text: "caption",
  state: "sent",
  media: { kind: "photo", photo },
  forward,
  replies: thread(2),
  ...extra,
})

let mounted: Mounted | undefined

afterEach(() => {
  mounted?.unmount()
  mounted = undefined
})

describe("MessageContent", () => {
  const env = createContentEnv({ names: { user: () => ({ name: "Grace" }), forwardTitle: () => "Ada" } })

  const minimalEnv = { ...env, layout: { minimal: { textWidth: 600 } } }

  function View(props: { source: { get(): MessageRow } }) {
    return <MessageContent message={props.source.get()} env={env} />
  }

  it("draws the forward line, the photo and the reply thread's summary", () => {
    const source = signal(row())
    mounted = mount(() => <View source={source} />)
    const root = mounted.container.querySelector("[data-message-content]")
    expect(root?.getAttribute("data-message-content")).toBe("7:m1")
    expect(mounted.container.querySelector("[data-media-kind='photo']")).not.toBeNull()
    expect(mounted.container.querySelector("img")?.getAttribute("src")).toBe("https://cdn.example/d.jpg")
    expect(mounted.container.textContent).toContain("Ada")
    expect(mounted.container.querySelector("button[aria-label='2 replies']")?.textContent).toContain("2 replies")
  })

  it("a fresh copy of the row changes nothing", () => {
    const source = signal(row())
    mounted = mount(() => <View source={source} />)
    mounted.mutations()
    update(() => source.set(row({ reactions: [{ emoji: "👍", count: 1, mine: true }] })))
    expect(mounted.mutations()).toBe(0)
  })

  it("a changed part updates that part and keeps the media element", () => {
    const source = signal(row())
    mounted = mount(() => <View source={source} />)
    const image = mounted.container.querySelector("img")
    mounted.mutations()
    update(() => source.set(row({ replies: thread(3) })))
    expect(mounted.container.textContent).toContain("3 replies")
    expect(mounted.container.querySelector("img")).toBe(image)
    expect(mounted.mutations()).toBeLessThanOrEqual(2)
  })

  it("marks what find in chat matched in an agent's message, in its text and in its code", () => {
    const text = "Deploy build 3327\ninline deploy --build 3327"
    const blocks: MessageRow["blocks"] = [
      { kind: "heading", level: 2, text: { offset: 0, length: 17 } },
      { kind: "code", language: "sh", text: { offset: 18, length: 26 } },
    ]
    const message = row({ text, blocks, media: undefined, forward: undefined, replies: undefined })
    mounted = mount(() => (
      <MessageContent
        message={message}
        env={env}
        highlightRanges={[
          [7, 12],
          [34, 39],
        ]}
      />
    ))
    const marks = [...mounted.container.querySelectorAll("mark[data-kind='find']")]
    expect(marks.map((mark) => [mark.closest("[data-block]")?.getAttribute("data-block"), mark.textContent])).toEqual([
      ["heading", "build"],
      ["code", "build"],
    ])
    // Drawn by the app, not in the browser's own yellow.
    expect(marks.map((mark) => mark.className)).toEqual(["find", "find"])
    expect(mounted.container.querySelector("pre")?.textContent).toBe("inline deploy --build 3327")
  })

  it("draws what a decided card came to like any text: what find matched is marked, and it runs in its own direction", () => {
    const title = "حذف الملفات"
    const outcome = "No, keep them (answered by Ada)"
    const text = `${title}\n${outcome}`
    const blocks: MessageRow["blocks"] = [
      { kind: "approval", title: { offset: 0, length: title.length }, state: "declined", actionIds: [], children: [] },
      { kind: "footer", text: { offset: title.length + 1, length: outcome.length } },
    ]
    const message = row({ text, blocks, media: undefined, forward: undefined, via: undefined })
    const from = text.indexOf("answered")
    mounted = mount(() => <MessageContent message={message} env={env} highlightRanges={[[from, from + 8]]} />)
    const mark = mounted.container.querySelector("[data-card='approval'] mark[data-kind='find']")
    expect(mark?.textContent).toBe("answered")
    expect(mark?.closest("[dir]")?.textContent).toBe(outcome)
  })

  it("draws nothing for a row without content, and appears when content arrives", () => {
    const source = signal(row({ media: undefined, forward: undefined, replies: undefined }))
    mounted = mount(() => <View source={source} />)
    expect(mounted.container.querySelector("[data-message-content]")).toBeNull()
    update(() => source.set(row()))
    expect(mounted.container.querySelector("[data-message-content]")).not.toBeNull()
  })

  it("draws your own message as anybody's in the minimal style: no bubble of the accent colour is around it", () => {
    const own = row({ out: true, media: undefined })
    mounted = mount(() => <MessageContent message={own} env={env} />)
    expect(mounted.container.querySelector(".lineOutgoing, .summaryOutgoing")).not.toBeNull()
    mounted.unmount()
    mounted = mount(() => <MessageContent message={own} env={minimalEnv} />)
    expect(mounted.container.querySelector(".lineIncoming")).not.toBeNull()
    expect(mounted.container.querySelector(".lineOutgoing, .summaryOutgoing")).toBeNull()
  })

  it("gives a photo a box of its own in the minimal style, not a bubble's to fill", () => {
    const box = () => mounted!.container.querySelector("[data-media-box]")!.className.split(" ")
    mounted = mount(() => <MessageContent message={row()} env={env} />)
    expect(box()).toContain("framed")
    mounted.unmount()
    mounted = mount(() => <MessageContent message={row()} env={minimalEnv} />)
    expect(box()).not.toContain("framed")
    expect(box()).toContain("roundedMinimal")
  })

  it("says which blocks take the whole width of a message without a bubble: code and right-to-left text, not words or quotes", () => {
    const text = "Hello שלום"
    const paragraph = (offset: number, length: number) => ({ kind: "paragraph", text: { offset, length } })
    const claims = (...blocks: unknown[]) => {
      mounted?.unmount()
      mounted = mount(() => <MessageContent message={row({ text, media: undefined, forward: undefined, replies: undefined, blocks: blocks as never })} env={minimalEnv} />)
      return mounted.container.querySelector("[data-claims-width]") !== null
    }
    expect(claims(paragraph(0, 5), { kind: "quote", children: [paragraph(0, 5)] })).toBe(false)
    expect(claims({ kind: "quote", children: [{ kind: "code", text: { offset: 0, length: 5 } }] })).toBe(true)
    expect(claims(paragraph(6, 4))).toBe(true)
  })

  it("draws tables, code and buttons for the page in the minimal style, not for a bubble's sides and gray", () => {
    const text = "sh\nName"
    const message = row({
      out: true,
      text,
      media: undefined,
      forward: undefined,
      replies: undefined,
      blocks: [
        { kind: "code", language: "sh", text: { offset: 0, length: 2 } },
        { kind: "table", rows: [[{ offset: 3, length: 4 }]], alignments: [] },
      ] as never,
      actions: [[{ actionId: "a", text: "Go", style: "default", action: { kind: "callback" } }]] as never,
    })
    const has = () => ["tableAtRoot", "codeHeaderOnPage", "onPage"].map((name) => mounted!.container.querySelector(`.${name}`) !== null)
    mounted = mount(() => <MessageContent message={message} env={env} />)
    expect(has()).toEqual([true, false, false])
    mounted.unmount()
    mounted = mount(() => <MessageContent message={message} env={minimalEnv} />)
    expect(has()).toEqual([false, true, true])
  })
})
