import Testing
@testable import InlineTranslation

@Suite("TranslationPolicy")
struct TranslationPolicyTests {
  let detector = TextLanguageDetector()

  @Test("translates others' messages that aren't in the target language")
  func foreign() {
    let persian = detector.detect("فیکس رو پوش کردم، چند دقیقه دیگه روی استیجینگ میاد")
    #expect(TranslationPolicy.shouldTranslate(persian, isOutgoing: false, into: .english))
    #expect(!TranslationPolicy.shouldTranslate(persian, isOutgoing: false, into: .persian))
  }

  @Test("English is translated for a Persian target, even for someone who also reads English")
  func englishIntoPersian() {
    let english = detector.detect("Can you take a look at the PR before standup tomorrow?")
    #expect(TranslationPolicy.shouldTranslate(english, isOutgoing: false, into: .persian))
  }

  @Test("never translates the user's own messages")
  func outgoing() {
    let persian = detector.detect("فیکس رو پوش کردم، چند دقیقه دیگه روی استیجینگ میاد")
    #expect(!TranslationPolicy.shouldTranslate(persian, isOutgoing: true, into: .english))
  }

  @Test("short replies translate only in a script the reader can't read")
  func shortReplies() {
    #expect(TranslationPolicy.shouldTranslate(detector.detect("ممنون"), isOutgoing: false, into: .english))
    #expect(!TranslationPolicy.shouldTranslate(detector.detect("ممنون"), isOutgoing: false, into: .persian))
    #expect(TranslationPolicy.shouldTranslate(detector.detect("好的"), isOutgoing: false, into: .english))
    #expect(!TranslationPolicy.shouldTranslate(detector.detect("merci"), isOutgoing: false, into: .english))
    #expect(!TranslationPolicy.shouldTranslate(detector.detect("ok"), isOutgoing: false, into: .english))
  }

  @Test("never translates the target language, emoji or links")
  func nothingToTranslate() {
    for text in ["Can you take a look at the PR before standup tomorrow?", "👍", "https://inline.chat"] {
      #expect(!TranslationPolicy.shouldTranslate(detector.detect(text), isOutgoing: false, into: .english))
    }
  }

  @Test("short Han replies aren't translated into Chinese or Japanese")
  func sameScriptFamily() {
    #expect(!TranslationPolicy.shouldTranslate(detector.detect("好的"), isOutgoing: false, into: .traditionalChinese))
  }
}
