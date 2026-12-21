import { describe, expect, it } from "bun:test"
import { reactionNotificationText } from "./reactionNotification"

describe("reaction notification text", () => {
  it("titles a DM alert with the reactor and quotes the message", () => {
    expect(
      reactionNotificationText({ reactorName: "Dena", emoji: "👍", chatTitle: undefined, messagePreview: "ship it" }),
    ).toEqual({
      title: "Dena",
      body: 'Reacted 👍 to "ship it"',
      bodyLoc: { key: 'Reacted %1$@ to "%2$@"', args: ["👍", "ship it"] },
    })
  })

  it("titles a thread alert with the thread and names the reactor in the body", () => {
    expect(
      reactionNotificationText({ reactorName: "Dena", emoji: "❤️", chatTitle: "Launch", messagePreview: "done" }),
    ).toEqual({
      title: "Launch",
      body: 'Dena reacted ❤️ to "done"',
      bodyLoc: { key: '%1$@ reacted %2$@ to "%3$@"', args: ["Dena", "❤️", "done"] },
    })
  })

  it("falls back when the name or message is unavailable", () => {
    expect(
      reactionNotificationText({ reactorName: undefined, emoji: "🔥", chatTitle: undefined, messagePreview: undefined }),
    ).toEqual({
      title: "Someone",
      body: "Reacted 🔥 to your message",
      titleLoc: { key: "Someone" },
      bodyLoc: { key: "Reacted %@ to your message", args: ["🔥"] },
    })
  })
})
