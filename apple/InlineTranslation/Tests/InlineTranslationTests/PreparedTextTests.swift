import Testing
@testable import InlineTranslation

@Suite("PreparedText")
struct PreparedTextTests {
  @Test("removes links, emails, mentions and domains")
  func removesLinks() {
    let text = PreparedText("Check https://inline.chat/docs inline.chat/help www.example.com/path mo@inline.chat @mo")
    #expect(text.text == "Check")
  }

  @Test("removes code spans and fenced blocks")
  func removesCode() {
    #expect(PreparedText("run `bun run check` now").text == "run now")
    #expect(PreparedText("before\n```swift\nlet x = try await api.send(req)\n```\nafter").text == "before after")
  }

  @Test("removes commands, paths and identifiers")
  func removesCommands() {
    #expect(PreparedText("/approve 297c1458 deny").text == "297c1458 deny")
    #expect(PreparedText("set replyThreadMode=thread in ~/config").text == "set in")
    #expect(PreparedText("call translate_book_farsi please").text == "call please")
  }

  @Test("removes emoji, skin tones and joiners but keeps the Persian zero-width non-joiner")
  func removesEmoji() {
    #expect(PreparedText("Thank you 🙏🏻").text == "Thank you")
    #expect(PreparedText("👨‍👩‍👧 ✅ 😂😂").letterCount == 0)
    let persian = PreparedText("برنامه‌ی اجرایی")
    #expect(persian.text.unicodeScalars.contains("\u{200C}"))
    #expect(persian.wordCount == 2)
  }

  @Test("counts letters by script")
  func scripts() {
    let mixed = PreparedText("این PR رو merge کردم")
    #expect(mixed.dominantScript == .arabic)
    #expect(mixed.count(.latin) == 7)
    let japanese = PreparedText("明日の会議")
    #expect(japanese.count(.kana) == 1)
    #expect(japanese.count(.han) == 4)
    #expect(PreparedText("12:30 v0.7.27 +1").letterCount == 1) // the "v"
  }
}
