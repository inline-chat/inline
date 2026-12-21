import Foundation
import InlineKit
import InlineTranslation
import Testing

@testable import Translation

@Suite("TranslationDetector")
@MainActor
struct TranslationDetectorTests {
  private let peer = Peer.user(id: 3)
  private let persian = ["سلام، فردا جلسه رو ساعت ده برگزار می\u{200C}کنیم؟", "فیکس رو پوش کردم، چند دقیقه دیگه روی استیجینگ میاد", "لطفا قبل از جلسه گزارش رو بخون"]
  private let english = "Can you take a look at the PR before standup tomorrow?"

  private func makeDetector() -> TranslationDetector {
    let defaults = UserDefaults(suiteName: "test.\(UUID().uuidString)")!
    let preferences = TranslationPreferencesStore(defaults: defaults)
    preferences.setMode(.off)
    return TranslationDetector(
      cache: LanguageDetectionCache(),
      readingLanguages: ReadingLanguagesStore(defaults: defaults, systemLanguages: { ["en"] }),
      preferences: preferences
    )
  }

  @Test("messages arriving one at a time are assessed with the ones before them")
  func liveConversation() async {
    let detector = makeDetector()
    await detector.analyzeMessages(peer: peer, messages: [message(1, english)])
    #expect(detector.assessment(for: peer)?.suggestsTranslation == false)

    await detector.analyzeMessages(peer: peer, messages: [message(2, persian[0])])
    #expect(detector.assessment(for: peer)?.suggestsTranslation == false)

    await detector.analyzeMessages(peer: peer, messages: [message(3, persian[1])])
    #expect(detector.assessment(for: peer)?.suggestsTranslation == false)

    await detector.analyzeMessages(peer: peer, messages: [message(4, persian[2])])
    let assessment = detector.assessment(for: peer)
    #expect(assessment?.suggestsTranslation == true)
    #expect(assessment?.foreignLanguage == .persian)
    #expect(assessment?.consideredCount == 4)
  }

  @Test("a new chat gets its button from one clear message")
  func newChat() async {
    let detector = makeDetector()
    await detector.analyzeMessages(peer: peer, messages: [message(1, persian[1])])
    #expect(detector.assessment(for: peer)?.suggestsTranslation == true)
    #expect(detector.assessment(for: peer)?.foreignLanguage == .persian)
  }

  private func message(_ id: Int64, _ text: String) -> FullMessage {
    let message = Message(
      messageId: id,
      fromId: 3,
      date: Date(timeIntervalSince1970: 0),
      text: text,
      peerUserId: 3,
      peerThreadId: nil,
      chatId: 11
    )
    return FullMessage(senderInfo: nil, message: message, reactions: [], repliedToMessage: nil, attachments: [], translations: [])
  }
}
