import { describe, expect, test } from "bun:test"
import { MessageEntity_Type } from "@inline-chat/protocol/core"
import { parseBlockContent, projectLiteralBlockContent } from "@in/server/modules/message/blockContent"
import { parseMarkdownWithSourceMap } from "@in/server/modules/message/parseMarkdown"
import {
  maxDocumentFileNamePreviewBytes,
  maxMessagePreviewBytes,
  messageNotificationBody,
  notificationBodyText,
  notificationText,
} from "./messagePreview"

describe("message notification preview", () => {
  test("preserves useful caption line breaks and keeps the media kind", () => {
    expect(messageNotificationBody({ mediaType: "photo", messageText: "  Look\n\n at\tthis  " })).toBe(
      "🖼️ Look\n\nat this",
    )
    expect(messageNotificationBody({ mediaType: "document", messageText: " \n ", documentFileName: "Plan.pdf" })).toBe("📄 Plan.pdf")
  })

  test("normalizes line endings and bounds blank paragraphs", () => {
    expect(notificationBodyText("  First\r\n Second\n\n\n\tThird  ")).toBe("First\nSecond\n\nThird")
    expect(notificationBodyText("One\u0085Two\u2028Three\u2029Four")).toBe("One\nTwo\nThree\nFour")
    expect(notificationText("  Ava\n\tLin  ")).toBe("Ava Lin")
  })

  test("uses the same explicit Unicode whitespace contract as Apple clients", () => {
    const input = "\uFEFF Alpha\u00A0Beta\u0085Gamma\t\u2003Delta \uFEFF"
    expect(notificationBodyText(input)).toBe("Alpha Beta\nGamma Delta")
    expect(notificationText(input)).toBe("Alpha Beta Gamma Delta")
    expect(notificationBodyText("A\u000B\u000CB")).toBe("A B")
  })

  test("distinguishes GIFs, voice duration, stickers, and nudges", () => {
    expect(messageNotificationBody({ mediaType: "video", isAnimated: true })).toBe("🎞️ GIF")
    expect(messageNotificationBody({ mediaType: "video", isAnimated: true, messageText: "Hello" })).toBe("🎞️ Hello")
    expect(messageNotificationBody({ mediaType: "voice", voiceDuration: 65 })).toBe("🎤 Voice message (1:05)")
    expect(messageNotificationBody({ mediaType: "voice", voiceDuration: NaN })).toBe("🎤 Voice message")
    expect(messageNotificationBody({ mediaType: "photo", isSticker: true })).toBe("🖼️ Sticker")
    expect(messageNotificationBody({ mediaType: "nudge" })).toBe("👋 Nudge")
    expect(messageNotificationBody({ mediaType: "nudge", messageText: "🚨" })).toBe("🚨 Urgent nudge")
  })

  test("truncates text without splitting surrogate pairs or composed emoji", () => {
    const family = "👨‍👩‍👧‍👦"
    const body = messageNotificationBody({ mediaType: null, messageText: family.repeat(100) })
    expect(body.endsWith("…")).toBe(true)
    expect(body.slice(0, -1).split(family).join("")).toBe("")
    expect(Buffer.byteLength(body, "utf8")).toBeLessThanOrEqual(maxMessagePreviewBytes)
    expect(messageNotificationBody({ mediaType: null, messageText: "a".repeat(239) + "😀tail" })).toBe("a".repeat(239) + "😀…")
    for (const grapheme of ["🇺🇳", "👍🏽", "1️⃣", "✈️", "👩‍💻"]) {
      expect(notificationBodyText(grapheme.repeat(241), 10_000)).toBe(grapheme.repeat(240) + "…")
    }
    expect(notificationBodyText("abc", 2)).toBe("")
  })

  test("includes media prefixes inside the final body budget", () => {
    const body = messageNotificationBody({ mediaType: "photo", messageText: "😀".repeat(240) })
    expect(body.startsWith("🖼️ ")).toBe(true)
    expect(body.endsWith("…")).toBe(true)
    expect(Buffer.byteLength(body, "utf8")).toBeLessThanOrEqual(maxMessagePreviewBytes)

    const document = messageNotificationBody({ mediaType: "document", documentFileName: "a".repeat(1_000) })
    expect(Array.from(new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(document))).toHaveLength(240)
    expect(document.endsWith("…")).toBe(true)
    expect(Buffer.byteLength(document, "utf8")).toBeLessThanOrEqual(maxMessagePreviewBytes)
  })

  test("preserves Persian text and combining marks at the character limit", () => {
    expect(messageNotificationBody({ mediaType: null, messageText: "سلام\nدنیا" })).toBe("سلام\nدنیا")
    expect(messageNotificationBody({ mediaType: null, messageText: "e\u0301".repeat(241) })).toBe("e\u0301".repeat(240) + "…")
  })

  test("uses a normalized document file name when there is no caption", () => {
    expect(
      messageNotificationBody({
        mediaType: "document",
        isSticker: false,
        documentFileName: "  Quarterly\nReport.pdf  ",
      }),
    ).toBe("📄 Quarterly Report.pdf")
  })

  test("keeps the generic document fallback when the file name is unavailable", () => {
    expect(messageNotificationBody({ mediaType: "document", isSticker: false })).toBe("📄 Document")
  })

  test("keeps caption text ahead of the document file name", () => {
    expect(
      messageNotificationBody({
        messageText: "Please review",
        mediaType: "document",
        isSticker: false,
        documentFileName: "Quarterly Report.pdf",
      }),
    ).toBe("📄 Please review")
  })

  test("bounds long ASCII document names before preview interpolation", () => {
    const body = messageNotificationBody({
      mediaType: "document",
      isSticker: false,
      documentFileName: `${"a".repeat(1_000)}.pdf`,
    })
    const fileNamePreview = body.slice("📄 ".length)

    expect(fileNamePreview.endsWith("…")).toBe(true)
    expect(Buffer.byteLength(fileNamePreview, "utf8")).toBeLessThanOrEqual(maxDocumentFileNamePreviewBytes)
  })

  test("bounds multibyte document names without producing invalid UTF-8", () => {
    const body = messageNotificationBody({
      mediaType: "document",
      isSticker: false,
      documentFileName: `${"季度报告".repeat(100)}.pdf`,
    })
    const fileNamePreview = body.slice("📄 ".length)

    expect(fileNamePreview.endsWith("…")).toBe(true)
    expect(fileNamePreview).not.toContain("�")
    expect(Buffer.byteLength(fileNamePreview, "utf8")).toBeLessThanOrEqual(maxDocumentFileNamePreviewBytes)
  })
})

describe("quotes in a message notification", () => {
  /** As the Mac, iPhone and web apps send it: each quote is a range of the text, without ">". */
  const sent = (...parts: (string | { quote: string })[]) => {
    const lines = parts.map((part) => (typeof part === "string" ? part : part.quote))
    const entities = parts.flatMap((part, index) =>
      typeof part === "string"
        ? []
        : [{
            type: MessageEntity_Type.BLOCKQUOTE,
            offset: BigInt(lines.slice(0, index).reduce((length, line) => length + line.length + 1, 0)),
            length: BigInt(part.quote.length),
            entity: { oneofKind: undefined },
          }],
    )
    const messageText = lines.join("\n")
    const blockContent = projectLiteralBlockContent(messageText, { entities })?.blockContent
    return messageNotificationBody({ messageText, blockContent, mediaType: null })
  }
  /** As bots, the command line and Android send it. */
  const sentAsMarkdown = (markdown: string) => {
    const parsed = parseMarkdownWithSourceMap(markdown)
    const blockContent = parseBlockContent(markdown, parsed)?.blockContent
    return messageNotificationBody({ messageText: parsed.text, blockContent, mediaType: null })
  }

  test("mark every quote, wherever it is", () => {
    expect(sent({ quote: "Cancel the launch?" }, "no", { quote: "Move it to Monday?" }, "yes")).toBe(
      "> Cancel the launch?\nno\n> Move it to Monday?\nyes",
    )
    expect(sent("About this:", { quote: "Cancel it?" }, "no")).toBe("About this:\n> Cancel it?\nno")
    expect(sent({ quote: "Cancel it?" })).toBe("> Cancel it?")
    expect(sentAsMarkdown("> Cancel it?\n\nno")).toBe("> Cancel it?\nno")
    expect(sentAsMarkdown("Two things:\n\n> Cancel it?\n> Tell them?\n\nno\n\n> Move it?\n\nyes")).toBe(
      "Two things:\n> Cancel it? Tell them?\nno\n> Move it?\nyes",
    )
    expect(sentAsMarkdown("- one\n\n  > Cancel it?\n\nno")).toBe("- one\n> Cancel it?\nno")
  })

  test("keep the words around a quote, and a list inside it, whole", () => {
    expect(sentAsMarkdown("> - Cancel it\n> - Tell them\n\nok")).toBe("> - Cancel it - Tell them\nok")
    expect(sent("so a >", { quote: "Cancel it?" }, "no")).toBe("so a >\n> Cancel it?\nno")
  })

  test("keep each quote to one short line, so the answer is still there", () => {
    expect(sent({ quote: "Cancel it.\n\nTell them." }, "no")).toBe("> Cancel it. Tell them.\nno")
    expect(sent({ quote: "👩‍👩‍👧".repeat(300) }, "no")).toBe(`> ${"👩‍👩‍👧".repeat(40)}…\nno`)
  })

  test("leave a message without quotes as it is", () => {
    expect(sent("a > b", "no")).toBe("a > b\nno")
  })
})
