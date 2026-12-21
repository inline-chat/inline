import Foundation
import InlineKit
import InlineTranslation
import Testing

@testable import Translation

@Suite("TranslationCoordinator")
struct TranslationCoordinatorTests {
  private let peer = Peer.user(id: 2)
  private let persian = "سلام، فردا جلسه رو ساعت ده برگزار می\u{200C}کنیم؟"
  private let japanese = "明日の会議は十時から始めましょうか？"
  private let english = "Can you take a look at the PR before standup tomorrow?"

  private func makeCoordinator(
    service: MockTranslationService,
    enabled: Bool = true,
    reads: [String] = ["en"],
    timeout: Duration = .seconds(5),
    translating: TranslatingLog = TranslatingLog()
  ) -> TranslationCoordinator {
    let defaults = UserDefaults(suiteName: "test.\(UUID().uuidString)")!
    let reading = ReadingLanguagesStore(defaults: defaults, systemLanguages: { reads })
    return TranslationCoordinator(
      service: service,
      isEnabled: { _ in enabled },
      readingLanguages: reading,
      detections: LanguageDetectionCache(),
      timeout: timeout,
      translating: { ids, peer, active in await translating.record(ids, active) }
    )
  }

  @Test("translates others' messages not in the target language, once")
  func translatesForeignOnce() async {
    let service = MockTranslationService()
    let coordinator = makeCoordinator(service: service)
    let messages = [
      message(1, persian),
      message(2, english),
      message(3, japanese, out: true),
    ]

    #expect(await coordinator.translate(peer: peer, messages: messages) == .completed)
    #expect(await service.requests == [[1]])
    #expect(await service.storedNotifications == [[1]])

    // Shown again: nothing to do.
    #expect(await coordinator.translate(peer: peer, messages: messages) == .completed)
    #expect(await service.requests == [[1]])
  }

  @Test("once on, everything not in the target is translated, even a language the user reads")
  func bilingual() async {
    let service = MockTranslationService()
    let coordinator = makeCoordinator(service: service, reads: ["en", "fa"])
    #expect(await coordinator.translate(peer: peer, messages: [message(1, persian), message(2, japanese), message(3, english)]) == .completed)
    #expect(await service.requests == [[1, 2]])
  }

  @Test("messages with a current translation are skipped; an edit translates again")
  func existingTranslation() async {
    let service = MockTranslationService()
    let coordinator = makeCoordinator(service: service)
    #expect(await coordinator.translate(peer: peer, messages: [message(1, persian, translatedAt: 0)]) == .completed)
    #expect(await service.requests.isEmpty)

    #expect(await coordinator.translate(peer: peer, messages: [message(1, persian, rev: 1, translatedAt: 0)]) == .completed)
    #expect(await service.requests == [[1]])
  }

  @Test("nothing happens while translation is off")
  func disabled() async {
    let service = MockTranslationService()
    let coordinator = makeCoordinator(service: service, enabled: false)
    #expect(await coordinator.translate(peer: peer, messages: [message(1, persian)]) == .cancelled)
    #expect(await service.requests.isEmpty)
  }

  @Test("a failed request leaves messages retryable and clears the translating state")
  func failure() async {
    let service = MockTranslationService()
    await service.failNextRequest()
    let log = TranslatingLog()
    let coordinator = makeCoordinator(service: service, translating: log)

    #expect(await coordinator.translate(peer: peer, messages: [message(1, persian)]) == .retryableFailure)
    #expect(await log.active.isEmpty)
    #expect(await coordinator.inFlightCount == 0)

    #expect(await coordinator.translate(peer: peer, messages: [message(1, persian)]) == .completed)
    #expect(await service.requests == [[1], [1]])
    #expect(await log.events == [([1], true), ([1], false), ([1], true), ([1], false)].map(TranslatingLog.Event.init))
  }

  @Test("a request that stores nothing is retried later")
  func notStored() async {
    let service = MockTranslationService()
    await service.setStoresTranslations(false)
    let coordinator = makeCoordinator(service: service)
    #expect(await coordinator.translate(peer: peer, messages: [message(1, persian)]) == .retryableFailure)
    #expect(await service.storedNotifications.isEmpty)

    await service.setStoresTranslations(true)
    #expect(await coordinator.translate(peer: peer, messages: [message(1, persian)]) == .completed)
    #expect(await service.requests == [[1], [1]])
  }

  @Test("a slow request times out and stays retryable")
  func timeout() async {
    let service = MockTranslationService()
    await service.setDelay(.seconds(2))
    let coordinator = makeCoordinator(service: service, timeout: .milliseconds(100))
    #expect(await coordinator.translate(peer: peer, messages: [message(1, persian)]) == .retryableFailure)
    #expect(await coordinator.inFlightCount == 0)
  }

  @Test("the same message is never in two requests at once")
  func concurrentDisplays() async {
    let service = MockTranslationService()
    await service.setDelay(.milliseconds(200))
    let coordinator = makeCoordinator(service: service)
    let messages = [message(1, persian), message(2, japanese)]

    async let first = coordinator.translate(peer: peer, messages: messages)
    async let second = coordinator.translate(peer: peer, messages: messages)
    let outcomes = await [first, second]

    #expect(await service.requests.flatMap { $0 }.sorted() == [1, 2])
    #expect(outcomes.contains(.completed))
  }

  @Test("sending messages are skipped but keep the batch retryable")
  func sending() async {
    let service = MockTranslationService()
    let coordinator = makeCoordinator(service: service)
    #expect(await coordinator.translate(peer: peer, messages: [message(1, persian, status: .sending)]) == .retryableFailure)
    #expect(await service.requests.isEmpty)
  }

  @Test("resetting a chat translates its messages again when shown")
  func reset() async {
    let service = MockTranslationService()
    let coordinator = makeCoordinator(service: service)
    _ = await coordinator.translate(peer: peer, messages: [message(1, persian)])
    await coordinator.reset(peer: peer)
    await service.forgetStored()
    _ = await coordinator.translate(peer: peer, messages: [message(1, persian)])
    #expect(await service.requests == [[1], [1]])
  }

  private func message(
    _ id: Int64,
    _ text: String,
    out: Bool = false,
    rev: Int64 = 0,
    status: MessageSendingStatus? = nil,
    translatedAt translationRevision: Int64? = nil
  ) -> FullMessage {
    var message = Message(
      messageId: id,
      fromId: out ? 1 : 2,
      date: Date(timeIntervalSince1970: 0),
      text: text,
      peerUserId: 2,
      peerThreadId: nil,
      chatId: 10
    )
    message.out = out
    message.rev = rev
    message.status = status
    let translations = translationRevision.map {
      [Translation(
        messageId: id,
        chatId: 10,
        translation: "translated",
        entities: nil,
        language: "en",
        date: Date(timeIntervalSince1970: 0),
        msgRev: $0
      )]
    } ?? []
    return FullMessage(
      senderInfo: nil,
      message: message,
      reactions: [],
      repliedToMessage: nil,
      attachments: [],
      translations: translations
    )
  }
}

actor MockTranslationService: TranslationService {
  struct Failure: Error {}

  private(set) var requests: [[Int64]] = []
  private(set) var storedNotifications: [[Int64]] = []
  private var stored: [Int64: Int64] = [:]
  private var failNext = false
  private var storesTranslations = true
  private var delay: Duration?

  func failNextRequest() { failNext = true }
  func setStoresTranslations(_ value: Bool) { storesTranslations = value }
  func setDelay(_ value: Duration) { delay = value }
  func forgetStored() { stored = [:] }

  func requestTranslations(peer: Peer, messageIDs: [Int64], language: String) async throws {
    requests.append(messageIDs)
    if let delay { try await Task.sleep(for: delay) }
    if failNext {
      failNext = false
      throw Failure()
    }
    if storesTranslations {
      for id in messageIDs { stored[id] = .max }
    }
  }

  func storedTranslationRevision(chatID: Int64, messageID: Int64, language: String) async throws -> Int64? {
    stored[messageID]
  }

  func translationsStored(_ messages: [Message], peer: Peer) async {
    storedNotifications.append(messages.map(\.messageId))
  }
}

actor TranslatingLog {
  struct Event: Equatable, Sendable {
    let ids: [Int64]
    let active: Bool
    init(_ pair: ([Int64], Bool)) {
      ids = pair.0
      active = pair.1
    }
  }

  private(set) var events: [Event] = []
  private(set) var active: Set<Int64> = []

  func record(_ ids: [Int64], _ isActive: Bool) {
    events.append(Event((ids, isActive)))
    if isActive { active.formUnion(ids) } else { active.subtract(ids) }
  }
}

@Suite("TranslationSettingsModel")
@MainActor
struct TranslationSettingsModelTests {
  @Test("reflects store changes and offers only languages the user doesn't read")
  func model() {
    let defaults = UserDefaults(suiteName: "test.\(UUID().uuidString)")!
    let reading = ReadingLanguagesStore(defaults: defaults, systemLanguages: { ["en", "fa"] })
    let preferences = TranslationPreferencesStore(defaults: defaults)
    let model = TranslationSettingsModel(reading: reading, preferences: preferences)

    #expect(model.mode == .suggest)
    #expect(!model.addableLanguages.contains(.persian))
    #expect(model.addableLanguages.contains(.japanese))

    model.setMode(.automatic)
    model.add(.japanese)
    #expect(model.mode == .automatic)
    #expect(model.entries.map(\.language) == [.english, .persian, .japanese])
    #expect(!model.addableLanguages.contains(.japanese))

    model.remove(model.entries[2])
    #expect(model.entries.map(\.language) == [.english, .persian])

    model.setTarget(.japanese)
    #expect(model.customTarget == .japanese)
    #expect(model.entries.first == ReadingLanguageEntry(language: .japanese, isRemovable: false))
  }
}
