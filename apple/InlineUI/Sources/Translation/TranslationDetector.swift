import Combine
import Foundation
import InlineKit
import InlineTranslation
import Logger

/// Decides whether to offer translation for a chat, from its recent messages.
///
/// Each message is detected once (cached by message and revision). Only a chat mostly in a
/// language the user doesn't read is offered; see `ChatLanguageAssessor`. The user's own
/// confident messages teach `ReadingLanguagesStore` which languages they read.
public final class TranslationDetector: @unchecked Sendable {
  public static let shared = TranslationDetector()

  public struct DetectionResult: Sendable {
    public let peer: Peer
    public let assessment: ChatLanguageAssessment

    public var needsTranslation: Bool { assessment.suggestsTranslation }
    public var foreignLanguage: LanguageTag? { assessment.foreignLanguage }
  }

  /// Recent messages looked at per chat.
  static let sampleLimit = 40

  private let log = Log.scoped("TranslationDetector", level: .info)
  private let cache: LanguageDetectionCache
  private let readingLanguages: ReadingLanguagesStore
  private let assessor = ChatLanguageAssessor()
  @MainActor private let publisher = PassthroughSubject<DetectionResult, Never>()
  @MainActor private var latest: [Peer: ChatLanguageAssessment] = [:]

  init(cache: LanguageDetectionCache = .shared, readingLanguages: ReadingLanguagesStore = .shared) {
    self.cache = cache
    self.readingLanguages = readingLanguages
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

  /// Assesses a chat from its loaded messages (oldest to newest). Detection runs off the main thread.
  public func analyzeMessages(peer: Peer, messages: [FullMessage]) async {
    guard await !TranslationAlertDismiss.shared.isDismissedForPeer(peer) else { return }

    let candidates: [(request: LanguageDetectionCache.Request, isOutgoing: Bool)] = messages
      .suffix(Self.sampleLimit)
      .compactMap { full in
        let message = full.message
        guard !message.isServiceMessage, let text = message.text, !text.isEmpty else { return nil }
        let key = LanguageDetectionCache.Key(chatID: message.chatId, messageID: message.messageId, revision: message.rev)
        return (.init(key: key, text: text), message.out == true)
      }

    let results = await cache.detections(for: candidates.map(\.request))
    var samples: [ChatLanguageSample] = []
    samples.reserveCapacity(results.count)
    for (result, candidate) in zip(results, candidates) {
      if candidate.isOutgoing, let language = result.detection.language {
        let key = candidate.request.key
        readingLanguages.recordWrittenMessage("\(key.chatID):\(key.messageID)", in: language)
      }
      samples.append(ChatLanguageSample(detection: result.detection, isOutgoing: candidate.isOutgoing))
    }

    let assessment = assessor.assess(samples, reading: readingLanguages.current)
    log.trace("Assessed \(peer): \(assessment)")
    await MainActor.run {
      latest[peer] = assessment
      publisher.send(DetectionResult(peer: peer, assessment: assessment))
    }
  }
}
