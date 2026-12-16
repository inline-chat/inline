import Combine
import Foundation
import InlineKit
import InlineTranslation
import Logger
import Synchronization

/// Decides whether to offer translation for a chat, from its recent messages.
///
/// Each message is detected once (cached by message and revision). Only a chat mostly in a
/// language the user doesn't read counts; see `ChatLanguageAssessor`. What happens then
/// depends on the mode (`ChatTranslationSuggestion`): ask once per language, turn translation
/// on by itself, or nothing. The user's own confident messages teach `ReadingLanguagesStore`
/// which languages they read.
public final class TranslationDetector: @unchecked Sendable {
  public static let shared = TranslationDetector()

  public struct DetectionResult: Sendable {
    public let peer: Peer
    public let assessment: ChatLanguageAssessment
    public let action: ChatTranslationAction

    public var needsTranslation: Bool { assessment.suggestsTranslation }
    /// Ask the user, once for this language.
    public var shouldPrompt: Bool {
      if case .prompt = action { return true }
      return false
    }
    public var foreignLanguage: LanguageTag? { assessment.foreignLanguage }
  }

  /// Recent messages looked at per chat.
  static let sampleLimit = 40

  private let log = Log.scoped("TranslationDetector", level: .info)
  private let cache: LanguageDetectionCache
  private let readingLanguages: ReadingLanguagesStore
  private let preferences: TranslationPreferencesStore
  private let assessor = ChatLanguageAssessor()
  @MainActor private let publisher = PassthroughSubject<DetectionResult, Never>()
  @MainActor private var latest: [Peer: ChatLanguageAssessment] = [:]
  /// The newest batch applied to `latest` per chat; an older batch finishing late is dropped.
  @MainActor private var applied: [Peer: Int] = [:]
  /// Each chat's most recent samples by message ID, so a few new messages are assessed together
  /// with the ones before them, and a running batch number.
  private let recent = Mutex<(samples: [Peer: [Int64: ChatLanguageSample]], batch: Int)>(([:], 0))

  init(
    cache: LanguageDetectionCache = .shared,
    readingLanguages: ReadingLanguagesStore = .shared,
    preferences: TranslationPreferencesStore = .shared
  ) {
    self.cache = cache
    self.readingLanguages = readingLanguages
    self.preferences = preferences
  }

  /// Emits each chat's assessment after analysis.
  @MainActor
  public var needsTranslation: AnyPublisher<DetectionResult, Never> {
    publisher.eraseToAnyPublisher()
  }

  /// The last assessment for a chat, if it was analyzed.
  @MainActor
  public func assessment(for peer: Peer) -> ChatLanguageAssessment? {
    latest[peer]
  }

  /// Assesses a chat from its loaded messages, or from new ones added to those seen before.
  /// Cheap to call on every new batch: each message is detected once. Detection runs off the main thread.
  public func analyzeMessages(peer: Peer, messages: [FullMessage]) async {
    let candidates: [(request: LanguageDetectionCache.Request, isOutgoing: Bool)] = messages
      .suffix(Self.sampleLimit)
      .compactMap { full in
        let message = full.message
        guard !message.isServiceMessage, let text = message.text, !text.isEmpty else { return nil }
        let key = LanguageDetectionCache.Key(chatID: message.chatId, messageID: message.messageId, revision: message.rev)
        return (.init(key: key, text: text), message.out == true)
      }

    let results = await cache.detections(for: candidates.map(\.request))
    var added: [Int64: ChatLanguageSample] = [:]
    for (result, candidate) in zip(results, candidates) {
      let key = candidate.request.key
      added[key.messageID] = ChatLanguageSample(detection: result.detection, isOutgoing: candidate.isOutgoing)
    }
    let (samples, batch) = recent.withLock { recent -> ([ChatLanguageSample], Int) in
      var merged = recent.samples[peer, default: [:]].merging(added) { _, new in new }
      let ordered = merged.keys.sorted()
      for id in ordered.dropLast(Self.sampleLimit) { merged[id] = nil }
      recent.samples[peer] = merged
      recent.batch += 1
      return (ordered.suffix(Self.sampleLimit).compactMap { merged[$0] }, recent.batch)
    }

    let assessment = assessor.assess(samples, reading: readingLanguages.current)
    log.trace("Assessed \(peer): \(assessment)")
    await MainActor.run {
      guard batch > applied[peer, default: 0] else { return }
      applied[peer] = batch
      let previous = latest[peer]
      latest[peer] = assessment
      let action = ChatTranslationSuggestion.action(for: assessment, context: context(for: peer))
      // Nothing new to show.
      if previous == assessment, action == .none { return }
      if case let .enable(language) = action {
        log.debug("Turning on translation from \(language) in \(peer)")
        if TranslationState.shared.setTranslationEnabled(true, for: peer) {
          preferences.markAutoEnabled(chat: peer.toString())
        }
      }
      publisher.send(DetectionResult(peer: peer, assessment: assessment, action: action))
    }
  }

  /// Everything `ChatTranslationSuggestion` needs to know about a chat right now.
  @MainActor
  public func context(for peer: Peer) -> ChatTranslationSuggestion.Context {
    ChatTranslationSuggestion.Context(
      mode: preferences.mode,
      isEnabled: TranslationState.shared.isTranslationEnabled(for: peer),
      reading: readingLanguages.current,
      promptedLanguages: preferences.promptedLanguages,
      isDismissedInChat: TranslationAlertDismiss.shared.isDismissedForPeer(peer),
      wasAutoEnabled: preferences.wasAutoEnabled(chat: peer.toString())
    )
  }
}
