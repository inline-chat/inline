import type { MediaContent } from "@inline/core-protocol"
import type { MessageID } from "@inline/ids"
import { describe, expect, it } from "vitest"
import { mediaFileName } from "./download"

const id = "42" as MessageID

describe("mediaFileName", () => {
  it("keeps a document's name, made safe, and names media that has none by kind and message", () => {
    const doc = { kind: "document", document: { fileName: "q3/report‮fdp.exe", mimeType: "application/pdf", size: 1 } } as MediaContent
    expect(mediaFileName(doc, id)).toBe("q3_reportfdp.exe")
    expect(mediaFileName({ kind: "photo", photo: { format: "png" } } as MediaContent, id)).toBe("photo-42.png")
    expect(mediaFileName({ kind: "photo", photo: {} } as MediaContent, id)).toBe("photo-42.jpg")
    expect(mediaFileName({ kind: "video", video: {} } as MediaContent, id)).toBe("video-42.mp4")
    expect(mediaFileName({ kind: "voice", voice: { mimeType: "audio/ogg; codecs=opus" } } as MediaContent, id)).toBe("voice-42.ogg")
    expect(mediaFileName({ kind: "voice", voice: { mimeType: "audio/x-m4a" } } as MediaContent, id)).toBe("voice-42.m4a")
    expect(mediaFileName({ kind: "voice", voice: { mimeType: "audio/../../x" } } as MediaContent, id)).toBe("voice-42.ogg")
  })
})
