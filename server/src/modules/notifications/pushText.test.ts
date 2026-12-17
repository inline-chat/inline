import { describe, expect, it } from "bun:test"
import { PUSH_TEXT, formatPushText, pushString } from "./pushText"
import { messageNotificationPreview } from "./messagePreview"

describe("push text", () => {
  it("fills implicit and positional arguments like String(format:)", () => {
    expect(formatPushText("%@ needs you", ["Codex"])).toBe("Codex needs you")
    expect(formatPushText('%1$@ added you to "%2$@" space', ["Mo", "Design"])).toBe('Mo added you to "Design" space')
  })

  it("keeps the English text and the key it came from", () => {
    expect(pushString(PUSH_TEXT.invitedToInline, "Dena")).toEqual({
      text: "Dena invited you to chat on Inline",
      loc: { key: "%@ invited you to chat on Inline", args: ["Dena"] },
    })
    expect(pushString(PUSH_TEXT.photo)).toEqual({ text: "🖼️ Photo", loc: { key: "🖼️ Photo" } })
  })

  it("localizes fixed message previews but never message text", () => {
    expect(messageNotificationPreview({ mediaType: "photo" })).toEqual({ text: "🖼️ Photo", loc: { key: "🖼️ Photo" } })
    expect(messageNotificationPreview({ mediaType: "voice", voiceDuration: 65 })).toEqual({
      text: "🎤 Voice message (1:05)",
      loc: { key: "🎤 Voice message (%@)", args: ["1:05"] },
    })
    expect(messageNotificationPreview({ mediaType: "photo", messageText: "look" })).toEqual({ text: "🖼️ look" })
    expect(messageNotificationPreview({ mediaType: "document", documentFileName: "plan.pdf" })).toEqual({
      text: "📄 plan.pdf",
    })
  })
})
