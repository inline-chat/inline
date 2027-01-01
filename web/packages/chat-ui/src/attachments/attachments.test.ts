import type { ExternalTaskAttachment, MessageActionButton, MessageActionRows, PhotoInfo, UrlPreviewAttachment } from "@inline/core-protocol"
import type { InlineID, PhotoID, UserID } from "@inline/ids"
import { describe, expect, it } from "vitest"
import { buttonRowHeight, buttonRowsModel, buttonsById, grantReason, minimalButtonRowHeight, minimalButtonRowsWidth, unavailableActionText } from "./buttons"
import { externalTaskHeadline, externalTaskModel } from "./external-task"
import { attachmentModels } from "./model"
import { urlPreviewModel } from "./url-preview"

const id = "1" as InlineID
const photo: PhotoInfo = { id: "9" as PhotoID, sizes: [{ type: "c", width: 320, height: 160, cdnUrl: "https://cdn/c" }] }

const preview = (extra: Partial<UrlPreviewAttachment>): UrlPreviewAttachment => ({ kind: "urlPreview", id, ...extra })

const adversarial = [
  "javascript:alert(1)",
  "JaVaScRiPt:alert(1)",
  "java\tscript:alert(1)",
  "data:text/html,<script>alert(1)</script>",
  "vbscript:msgbox(1)",
  "file:///etc/passwd",
  "https://user:pass@example.com/",
  "https://exa‮mple.com/",
  "//evil.example/",
  "blob:https://example.com/1",
]

describe("URL previews", () => {
  it("falls back for title and source like the Mac", () => {
    const model = urlPreviewModel(preview({ url: "https://www.Example.com/a", description: "About" }))
    expect(model).toMatchObject({
      layout: "compact",
      title: "example.com",
      source: "example.com",
      subtitle: "About",
      link: { kind: "web", href: "https://www.example.com/a" },
    })
    const named = urlPreviewModel(preview({ url: "https://youtu.be/x", provider: "youtube", title: "Talk", duration: 75, mediaType: "video" }))
    expect(named.source).toBe("YouTube")
    expect(named.subtitle).toBe("YouTube • 1:15")
  })

  it("chooses large or compact from the layout hints", () => {
    expect(urlPreviewModel(preview({ url: "https://a.example", photo, layout: { hasLargeMedia: true, showLargeMedia: true } })).layout).toBe("large")
    expect(urlPreviewModel(preview({ url: "https://a.example", photo, layout: { hasLargeMedia: false, showLargeMedia: true } })).layout).toBe("compact")
    expect(urlPreviewModel(preview({ url: "https://a.example", photo, layout: { hasLargeMedia: false, showLargeMedia: false } })).layout).toBe("compact")
    expect(urlPreviewModel(preview({ url: "https://a.example", photo, mediaType: "video" })).layout).toBe("large")
    expect(urlPreviewModel(preview({ url: "https://a.example", photo })).layout).toBe("compact")
    // One of several video links: the server says it has a large card and asks not to show it.
    expect(
      urlPreviewModel(preview({ url: "https://a.example", photo, mediaType: "video", layout: { hasLargeMedia: true, showLargeMedia: false } })).layout,
    ).toBe("compact")
    const large = urlPreviewModel(preview({ url: "https://a.example", photo, mediaType: "video" }))
    expect(large.media?.aspect).toBe(2)
  })

  it("caps descriptions at 110 (compact) or 420 (large) characters", () => {
    const long = "x".repeat(500)
    expect(urlPreviewModel(preview({ url: "https://a.example", description: long })).subtitle).toBe(`${"x".repeat(107)}...`)
    expect(
      urlPreviewModel(preview({ url: "https://a.example", description: long, photo, layout: { hasLargeMedia: true, showLargeMedia: true } }))
        .subtitle,
    ).toBe(`${"x".repeat(417)}...`)
  })

  it("never links an unsafe URL, and never plays an unsafe stream", () => {
    for (const url of adversarial) {
      const model = urlPreviewModel(
        preview({
          url,
          title: "T",
          photo,
          layout: { hasLargeMedia: true, showLargeMedia: true },
          media: { kind: "externalVideo", url },
        }),
      )
      expect(model.link, url).toBeUndefined()
      expect(model.media?.stream, url).toBeUndefined()
      // Text stays text.
      expect(model.title).toBe("T")
    }
    // App and mail links are not web links: the card does not open them.
    expect(urlPreviewModel(preview({ url: "inline://chat/5" })).link).toBeUndefined()
    expect(urlPreviewModel(preview({ url: "mailto:a@b.c" })).link).toBeUndefined()
  })

  it("shows a post on X whole, with or without a picture, and its author under it", () => {
    const post = { url: "https://x.com/a/status/1", provider: "x", title: "Ada (@ada) on X", description: "First line\nSecond line", author: "Ada" }
    const shown = { hasLargeMedia: true, showLargeMedia: true }
    const model = urlPreviewModel(preview({ ...post, layout: shown }))
    expect(model).toMatchObject({ layout: "large", title: undefined, subtitle: undefined, body: "First line\nSecond line", source: "X" })
    expect(model.author).toEqual({ name: "Ada", photo: undefined, preview: undefined })
    expect(model.media).toBeUndefined()
    expect(urlPreviewModel(preview({ ...post, layout: shown, photo })).media?.kind).toBe("image")
    // One of several links: a small card like any other.
    expect(urlPreviewModel(preview({ ...post, layout: { hasLargeMedia: true, showLargeMedia: false } }))).toMatchObject({
      layout: "compact",
      title: "Ada (@ada) on X",
      subtitle: "X • First line\nSecond line",
      body: undefined,
      author: undefined,
    })
    // An article has a title of its own.
    expect(urlPreviewModel(preview({ ...post, title: "On rows", mediaType: "article", layout: shown }))).toMatchObject({
      title: "On rows",
      subtitle: "First line\nSecond line",
      body: undefined,
    })
  })

  it("names a video's channel under the words, and then not its site beside them", () => {
    const talk = { url: "https://youtu.be/x", provider: "youtube", title: "Talk", description: "About rows", mediaType: "video" as const, photo }
    expect(urlPreviewModel(preview({ ...talk, author: "Inline", duration: 75 }))).toMatchObject({
      layout: "large",
      subtitle: "1:15 • About rows",
      source: "YouTube",
      author: { name: "Inline" },
    })
    expect(urlPreviewModel(preview(talk))).toMatchObject({ subtitle: "YouTube • About rows", author: undefined })
    // The stream's own length, when it has one.
    const embed = { kind: "embed" as const, url: "https://www.youtube.com/embed/x", duration: 90 }
    expect(urlPreviewModel(preview({ ...talk, media: embed, duration: 75 })).subtitle).toBe("YouTube • 1:30 • About rows")
  })

  it("keeps a place for a video without a picture", () => {
    const video = { url: "https://a.example", title: "Talk", mediaType: "video" as const }
    expect(urlPreviewModel(preview(video))).toMatchObject({ layout: "compact", media: { kind: "video", photo: undefined } })
    expect(urlPreviewModel(preview({ ...video, layout: { hasLargeMedia: true, showLargeMedia: true } }))).toMatchObject({
      layout: "large",
      media: { kind: "video", aspect: 16 / 9 },
    })
    expect(urlPreviewModel(preview({ url: "https://a.example", title: "Page" })).media).toBeUndefined()
  })
})

describe("external tasks", () => {
  const task = (extra: Partial<ExternalTaskAttachment>): ExternalTaskAttachment => ({
    kind: "externalTask",
    id,
    taskId: "LIN-1",
    application: "Linear",
    title: "",
    url: "https://linear.app/x",
    ...extra,
  })

  it("words the headline like the Mac", () => {
    const linear = externalTaskModel(task({ assigneeUserId: "7" as UserID }))
    expect(externalTaskHeadline(linear, "Ada")).toBe("Ada created a Linear issue")
    expect(linear.title).toBe("Untitled")
    expect(externalTaskHeadline(externalTaskModel(task({ application: "notion", assigneeUserId: "7" as UserID })), "Ada")).toBe(
      "Ada will do",
    )
    expect(externalTaskHeadline(externalTaskModel(task({})), "Ada")).toBe("Unassigned")
    expect(externalTaskModel(task({ url: "javascript:alert(1)" })).link).toBeUndefined()
  })

  it("maps a row's attachments in order, skipping unknown kinds", () => {
    const models = attachmentModels({
      attachments: [preview({ url: "https://a.example" }), { kind: "unknown", id }, task({})],
    })
    expect(models.map((model) => model.kind)).toEqual(["urlPreview", "externalTask"])
  })
})

describe("bot buttons", () => {
  const button = (actionId: string, action: MessageActionButton["action"], extra: Partial<MessageActionButton> = {}): MessageActionButton => ({
    actionId,
    text: actionId,
    style: "default",
    action,
    ...extra,
  })

  it("makes every button of a row taller when one has a second line", () => {
    const { rows } = buttonRowsModel([
      [button("a", { kind: "callback" }, { subtitle: "on main" }), button("b", { kind: "callback" })],
      [button("c", { kind: "callback" })],
    ])
    expect(rows[0]!.map((item) => item.subtitle)).toEqual(["on main", undefined])
    expect(rows.map(buttonRowHeight)).toEqual([42, 28])
    expect(rows.map(minimalButtonRowHeight)).toEqual([38, 24])
    expect([[], [1], [2, 1], [3]].map((rows) => minimalButtonRowsWidth(rows.map((length) => Array(length).fill(0))))).toEqual([180, 180, 224, 338])
  })

  it("resolves behaviors and refuses unsafe URLs", () => {
    const rows: MessageActionRows = [
      [
        button("cb", { kind: "callback" }, { style: "primary", confirm: { title: "" } }),
        button("copy", { kind: "copyText", text: "abc" }),
      ],
      [button("web", { kind: "openUrl", url: "https://example.com" }), button("app", { kind: "openUrl", url: "inline://chat/5" })],
      [button("compose", { kind: "compose", text: "  hi  " }), button("empty", { kind: "compose", text: "   " })],
      [button("unknown", { kind: "unknown" })],
    ]
    const model = buttonRowsModel(rows)
    const behaviors = model.rows.flat().map((item) => [item.actionId, item.behavior.kind])
    expect(behaviors).toEqual([
      ["cb", "callback"],
      ["copy", "copy"],
      ["web", "openUrl"],
      ["app", "openUrl"],
      ["compose", "compose"],
      ["empty", "unavailable"],
      ["unknown", "unavailable"],
    ])
    expect(model.rows[0]?.[0]?.confirm).toEqual({ title: "cb", text: undefined, confirmLabel: "cb" })
    expect(model.rows[2]?.[0]?.behavior).toEqual({ kind: "compose", text: "hi" })

    for (const url of [...adversarial, "codex://threads/1", "ftp://example.com"]) {
      const [only] = buttonRowsModel([[button("x", { kind: "openUrl", url })]]).rows.flat()
      expect(only?.behavior, url).toEqual({ kind: "unavailable", reason: unavailableActionText })
    }
  })

  it("leaves claimed buttons out and drops empty rows", () => {
    const rows: MessageActionRows = [[button("a", { kind: "callback" })], [button("b", { kind: "callback" })]]
    expect(buttonRowsModel(rows, new Set(["a"])).rows.map((row) => row.map((item) => item.actionId))).toEqual([["b"]])
  })

  it("picks card buttons by ID, deduplicated and labelled", () => {
    const rows: MessageActionRows = [[button("a", { kind: "callback" }), button("b", { kind: "callback" }, { text: " " })]]
    expect(buttonsById(rows, ["a", "missing", "a", "b"]).map((item) => item.actionId)).toEqual(["a"])
  })

  it("words grant reasons like the Mac", () => {
    expect(grantReason("approve")).toBe("Only the agent’s owner can approve")
    expect(grantReason("invoke", { owner: "Ada", agent: "Scout" })).toBe("Ask Ada for access to Scout")
    expect(grantReason("access")).toBe("Only people with access to this agent can answer")
    expect(grantReason("steer", { owner: "Ada" })).toBe("Only Ada and people they allow can steer this agent")
    expect(grantReason("owner")).toBe("Only the agent’s owner can change this")
    expect(grantReason("unknown")).toBe("You can’t use this")
  })
})
