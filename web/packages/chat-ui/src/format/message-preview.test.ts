import type { MediaContent } from "@inline/core-protocol"
import { describe, expect, it } from "vitest"
import { messagePreview, messagePreviewPhoto } from "./message-preview"

const photo = { id: "1", sizes: [] } as never
const row = (media?: unknown, text = "") => ({ text, ...(media ? { media: media as MediaContent } : {}) })

describe("a message in one line", () => {
  it("is named by its media when it has no words", () => {
    expect(messagePreview(row({ kind: "photo", photo }))).toBe("Photo")
    expect(messagePreview(row({ kind: "photo", photo, sticker: true }))).toBe("Sticker")
    expect(messagePreview(row({ kind: "video", video: {} }))).toBe("Video")
    expect(messagePreview(row({ kind: "video", video: { animated: true } }))).toBe("GIF")
    expect(messagePreview(row({ kind: "voice", voice: {} }))).toBe("Voice message")
    expect(messagePreview(row({ kind: "document", document: { fileName: "Q3.pdf" } }))).toBe("\u{1F4C4} Q3.pdf")
    expect(messagePreview(row())).toBe("Message")
  })

  it("is its words when it has some", () => {
    expect(messagePreview(row({ kind: "photo", photo }, "the\nplan"))).toBe("the plan")
    expect(messagePreview(row(undefined, "a long one"), 4)).toBe("a l\u2026")
  })

  it("has the picture of a photo or a video", () => {
    expect(messagePreviewPhoto(row({ kind: "photo", photo }))).toBe(photo)
    expect(messagePreviewPhoto(row({ kind: "video", video: { thumbnail: photo } }))).toBe(photo)
    expect(messagePreviewPhoto(row({ kind: "video", video: {} }))).toBeUndefined()
    expect(messagePreviewPhoto(row({ kind: "document", document: { fileName: "a", thumbnail: photo } }))).toBeUndefined()
  })
})
