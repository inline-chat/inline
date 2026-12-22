import type { MessageRow, MessageRowId } from "@inline/core-protocol"
import type { ChatID, MessageID, UserID } from "@inline/ids"
import { createTimeFormatter } from "@inline/chat-ui"
import { describe, expect, it } from "vitest"
import { spokenBody, spokenMessage } from "./message-speech"

const now = Date.UTC(2026, 11, 22, 20, 0)
const formatter = createTimeFormatter({ locale: "en-US", timeZone: "UTC", now: () => now })
const row = (more: Partial<MessageRow> = {}): MessageRow => ({
  kind: "message",
  id: "5:1" as MessageRowId,
  chatId: "5" as ChatID,
  messageId: "1" as MessageID,
  fromId: "2" as UserID,
  out: false,
  date: Date.UTC(2026, 11, 22, 15, 7) / 1000,
  text: "Sounds\n  good",
  state: "sent",
  ...more,
})
/** Plain spaces: `Intl` puts a narrow one before "PM". */
const say = (message: MessageRow, more: Partial<Parameters<typeof spokenMessage>[0]> = {}) =>
  spokenMessage({ message, sender: "Ada", formatter, ...more }).replace(/\u202f/g, " ")

describe("a message in words", () => {
  it("says who, what and when", () => {
    expect(say(row())).toBe("Ada, Sounds good, 3:07 PM")
    expect(say(row({ date: Date.UTC(2026, 11, 21, 9, 30) / 1000 }))).toBe("Ada, Sounds good, Yesterday 9:30 AM")
  })

  it("says the viewer's own as You, and a state only when it is not sent", () => {
    expect(say(row({ out: true }))).toBe("You, Sounds good, 3:07 PM")
    expect(say(row({ out: true, state: "failed" }))).toBe("You, Sounds good, 3:07 PM, Failed to send")
  })

  it("says what the row draws beside the text", () => {
    const message = row({
      editDate: 1,
      replyToMessageId: "9" as MessageID,
      reactions: [
        { emoji: "👍", count: 2, mine: true },
        { emoji: "🎉", count: 0, mine: false },
      ],
    })
    expect(say(message, { replyTo: "Mo", emojiName: () => "thumbs up", selected: true })).toBe(
      "Selected, Ada, replying to Mo, Sounds good, 3:07 PM, edited, Reactions: thumbs up 2 with yours",
    )
    expect(say(row({ replyToMessageId: "9" as MessageID }))).toBe("Ada, reply, Sounds good, 3:07 PM")
  })

  it("names media, then its caption", () => {
    const photo = { kind: "photo", photo: { id: "1", sizes: [] } } as unknown as MessageRow["media"]
    const file = { kind: "document", document: { fileName: "report.pdf" } } as unknown as MessageRow["media"]
    const voice = { kind: "voice", voice: { duration: 72.4 } } as unknown as MessageRow["media"]
    expect(spokenBody(row({ media: photo!, text: "" }))).toBe("Photo")
    expect(spokenBody(row({ media: photo! }))).toBe("Photo, Sounds good")
    expect(spokenBody(row({ media: photo! }), { album: 4 })).toBe("Album, 4 items, Sounds good")
    expect(spokenBody(row({ media: file!, text: "" }))).toBe("File report.pdf")
    expect(spokenBody(row({ media: voice!, text: "" }))).toBe("Voice message, 1:12")
    expect(spokenBody(row({ text: "" }))).toBe("Message")
  })

  it("says the translation the list shows, and a service message's own words", () => {
    expect(say(row(), { text: "Klingt gut" })).toBe("Ada, Klingt gut, 3:07 PM")
    expect(say(row({ service: { kind: "threadBacklink", sourceTitle: "Launch" } as MessageRow["service"], text: "" }))).toBe("Linked from Launch, 3:07 PM")
  })
})
