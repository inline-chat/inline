import { describe, expect, it } from "vitest"
import { notificationBody, notificationContent, reactionContent } from "./content"
import { chatRow, message, userRow } from "./test-support"

describe("notification content", () => {
  it("follows the Mac body rules for media, nudges and services", () => {
    expect(notificationBody(message(1, 1, "", { media: { kind: "photo", photo: {} as never } }))).toBe("\u{1F5BC}\u{FE0F} Photo")
    expect(notificationBody(message(1, 1, "look", { media: { kind: "photo", photo: {} as never } }))).toBe("\u{1F5BC}\u{FE0F} look")
    expect(
      notificationBody(message(1, 1, "", { media: { kind: "voice", voice: { duration: 75 } as never } })),
    ).toBe("\u{1F3A4} Voice message (1:15)")
    expect(
      notificationBody(message(1, 1, "", { media: { kind: "document", document: { fileName: "a\nb.pdf" } as never } })),
    ).toBe("\u{1F4C4} a b.pdf")
    expect(notificationBody(message(1, 1, "\u{1F44B}", { media: { kind: "nudge" } }))).toBe("\u{1F44B} Nudge")
    expect(notificationBody(message(1, 1, "", { service: { kind: "pinnedMessage" } }))).toBe("Pinned a message")
    expect(notificationBody(message(1, 1, "  "))).toBe("New message")
  })

  it("is one line with no control or bidi override characters", () => {
    const body = notificationBody(message(1, 1, "a‮b\n\nc\u0007"))
    expect(body).toBe("ab c")
  })

  it("names an unknown sender and an untitled thread", () => {
    expect(notificationContent({ message: message(1, 1, "hi"), sender: undefined, chat: undefined, isDirect: true })).toEqual({
      title: "Unknown",
      body: "hi",
    })
    expect(
      notificationContent({ message: message(1, 1, "hi"), sender: undefined, chat: undefined, isDirect: false }).title,
    ).toBe("New Message")
  })

  it("words a reaction as the Mac does", () => {
    const base = { message: message(1, 1, "Ship  it\ntoday"), sender: userRow(1, "Ann"), emoji: "\u{1F389}", chat: chatRow(1, { title: "Design" }) }
    const space = { kind: "space" as const, id: "3" as never, name: "Acme" }
    expect(reactionContent({ ...base, isDirect: true })).toEqual({ title: "Ann", body: 'Reacted \u{1F389} to "Ship it today"' })
    expect(reactionContent({ ...base, space, isDirect: false })).toEqual({ title: "Design (Acme)", body: 'Ann reacted \u{1F389} to "Ship it today"' })
    expect(reactionContent({ ...base, message: message(1, 1, ""), sender: undefined, chat: undefined, isDirect: false })).toEqual({
      title: "Thread",
      body: "Someone reacted \u{1F389} to your message",
    })
  })
})
