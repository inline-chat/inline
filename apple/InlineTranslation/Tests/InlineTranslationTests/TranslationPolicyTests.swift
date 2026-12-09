import Testing
@testable import InlineTranslation

@Suite("TranslationPolicy")
struct TranslationPolicyTests {
  let englishReader = ReadingLanguages(target: .english)
  let bilingualReader = ReadingLanguages(target: .english, readable: [.persian])
  let detector = TextLanguageDetector()

  @Test("translates others' messages in unreadable languages")
  func foreign() {
    let persian = detector.detect("فیکس رو پوش کردم، چند دقیقه دیگه روی استیجینگ میاد")
    #expect(TranslationPolicy.shouldTranslate(persian, isOutgoing: false, reading: englishReader))
    #expect(!TranslationPolicy.shouldTranslate(persian, isOutgoing: false, reading: bilingualReader))
  }

  @Test("never translates the user's own messages")
  func outgoing() {
    let persian = detector.detect("فیکس رو پوش کردم، چند دقیقه دیگه روی استیجینگ میاد")
    #expect(!TranslationPolicy.shouldTranslate(persian, isOutgoing: true, reading: englishReader))
  }

  @Test("short replies translate only in a script the reader can't read")
  func shortReplies() {
    #expect(TranslationPolicy.shouldTranslate(detector.detect("ممنون"), isOutgoing: false, reading: englishReader))
    #expect(!TranslationPolicy.shouldTranslate(detector.detect("ممنون"), isOutgoing: false, reading: bilingualReader))
    #expect(TranslationPolicy.shouldTranslate(detector.detect("好的"), isOutgoing: false, reading: englishReader))
    #expect(!TranslationPolicy.shouldTranslate(detector.detect("merci"), isOutgoing: false, reading: englishReader))
    #expect(!TranslationPolicy.shouldTranslate(detector.detect("ok"), isOutgoing: false, reading: englishReader))
  }

  @Test("never translates readable languages, emoji or links")
  func nothingToTranslate() {
    for text in ["Can you take a look at the PR before standup tomorrow?", "👍", "https://inline.chat"] {
      #expect(!TranslationPolicy.shouldTranslate(detector.detect(text), isOutgoing: false, reading: englishReader))
    }
  }

  @Test("a Chinese reader reads short Chinese replies in either script")
  func chineseReader() {
    let reader = ReadingLanguages(target: .traditionalChinese)
    #expect(!TranslationPolicy.shouldTranslate(detector.detect("好的"), isOutgoing: false, reading: reader))
  }
}
