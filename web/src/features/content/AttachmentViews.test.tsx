// @vitest-environment happy-dom
/** Link previews and task cards: what they say, what opens, and that they never decide how wide a bubble is. */
import type { MessageAttachmentContent, MessageRow } from "@inline/core-protocol"
import type { ChatID, InlineID, UserID } from "@inline/ids"
import { mount, type Mounted } from "@inline/reactive/solid/testing"
import { afterEach, describe, expect, it } from "vitest"
import { readStylexStyles } from "../../../packages/ui/src/theme/stylex-source"
import { createContentEnv } from "./env"
import { MessageContent } from "./MessageContent"

let mounted: Mounted | undefined
afterEach(() => {
  mounted?.unmount()
  mounted = undefined
})

const id = "1" as InlineID
const env = createContentEnv({ names: { user: () => ({ name: "Ada" }) } })

const show = (attachments: MessageAttachmentContent[], out = false): HTMLElement => {
  const message: MessageRow = {
    kind: "message",
    id: "7:m1",
    chatId: "7" as ChatID,
    messageId: "1" as never,
    fromId: "9" as UserID,
    out,
    date: 1,
    text: "Look",
    attachments,
    state: "sent",
  }
  mounted = mount(() => <MessageContent message={message} env={env} />)
  return mounted.container
}

const words = (root: ParentNode, selector: string) => [...root.querySelectorAll(selector)].map((element) => element.textContent)

describe("a link's card", () => {
  it("has a post's words whole, its author under them, and opens the post", () => {
    const root = show([
      {
        kind: "urlPreview",
        id,
        url: "https://x.com/inline/status/1",
        provider: "x",
        author: "Inline",
        title: "Inline (@inline) on X",
        description: "First line\nSecond line",
        layout: { hasLargeMedia: true, showLargeMedia: true },
      },
    ])
    const card = root.querySelector("a")
    expect(card?.getAttribute("href")).toBe("https://x.com/inline/status/1")
    expect(card?.getAttribute("rel")).toBe("noopener noreferrer")
    expect(words(card!, ".description")).toEqual(["First line\nSecond line"])
    expect(words(card!, ".authorName, .authorSource")).toEqual(["Inline", "X"])
    expect(card?.querySelector(".title, [data-media-box]")).toBeNull()
  })

  it("opens nothing, and does not answer the pointer, when its address is refused", () => {
    const root = show([{ kind: "urlPreview", id, url: "javascript:alert(1)", title: "Not a link" }])
    expect(root.querySelector("a")).toBeNull()
    expect(words(root, ".title")).toEqual(["Not a link"])
    expect(root.querySelector(".compact")?.classList.contains("ground")).toBe(true)
  })

  it("marks a video with or without a picture, small and large", () => {
    const video = { kind: "urlPreview" as const, id, url: "https://a.example/v", title: "Talk", mediaType: "video" as const }
    expect(show([video]).querySelector(".compact [data-media-box] .playOnThumbnail")).not.toBeNull()
    mounted?.unmount()
    const large = show([{ ...video, layout: { hasLargeMedia: true, showLargeMedia: true } }])
    expect(large.querySelector(".large [data-media-box] .playOnCard")).not.toBeNull()
  })

  it("fills its bubble without asking for the width of its words", () => {
    const styles = readStylexStyles("src/features/content/AttachmentViews.tsx")
    expect(styles.card).toMatchObject({ inlineSize: 0, minInlineSize: "100%" })
    expect(styles.list).toMatchObject({ gridTemplateColumns: "minmax(0, 1fr)", alignSelf: "stretch" })
  })
})

describe("a task's card", () => {
  it("says who and what, with the box ticked once it is done", () => {
    const task = { kind: "externalTask" as const, id, taskId: "n1", application: "notion", title: "Write the post", assigneeUserId: "3" as UserID }
    const root = show([task, { ...task, id: "2" as InlineID, title: "", status: "done", assigneeUserId: undefined as never }], true)
    const cards = [...root.querySelectorAll(".task")]
    expect(cards.map((card) => words(card, ".ellipsis"))).toEqual([
      ["Ada will do", "Write the post"],
      ["Unassigned", "Untitled"],
    ])
    // The box alone, then with its tick; the first card also has the person's picture.
    expect(cards.map((card) => card.querySelectorAll("svg path").length)).toEqual([0, 1])
    expect(cards.map((card) => card.querySelectorAll(".taskMark").length)).toEqual([2, 1])
  })
})
