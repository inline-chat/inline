/// One message's detected language, oldest to newest in a chat.
public struct ChatLanguageSample: Sendable, Hashable {
  public var detection: LanguageDetection
  public var isOutgoing: Bool

  public init(detection: LanguageDetection, isOutgoing: Bool) {
    self.detection = detection
    self.isOutgoing = isOutgoing
  }
}

/// Whether a chat is written in a language the user doesn't read.
public struct ChatLanguageAssessment: Sendable, Hashable {
  /// The most common unreadable language among recent messages from others.
  public let foreignLanguage: LanguageTag?
  /// Recent messages from others in an unreadable language.
  public let foreignCount: Int
  /// Recent messages from others with a confident language.
  public let consideredCount: Int
  /// Offer translation: enough of the chat is in a language the user doesn't read.
  public let suggestsTranslation: Bool

  public static let none = ChatLanguageAssessment(foreignLanguage: nil, foreignCount: 0, consideredCount: 0, suggestsTranslation: false)

  public init(foreignLanguage: LanguageTag?, foreignCount: Int, consideredCount: Int, suggestsTranslation: Bool) {
    self.foreignLanguage = foreignLanguage
    self.foreignCount = foreignCount
    self.consideredCount = consideredCount
    self.suggestsTranslation = suggestsTranslation
  }
}

/// Decides when a chat warrants offering translation: most of the recent messages from others
/// are in languages the user doesn't read, and at least three of them are. A new chat, where
/// others have written only one or two messages, qualifies sooner if those messages are
/// conclusive: near certain and long enough (see `TextLanguageDetector`).
///
/// Only confident detections count; short replies, links and emoji are ignored, as are the
/// user's own messages.
public struct ChatLanguageAssessor: Sendable {
  public struct Configuration: Sendable, Hashable {
    /// Recent confident messages from others to look at.
    public var window = 20
    /// Foreign messages needed besides being the majority, so one short message never decides.
    public var minimumForeignMessages = 3

    public init() {}
  }

  public let configuration: Configuration

  public init(configuration: Configuration = Configuration()) {
    self.configuration = configuration
  }

  /// - Parameter samples: messages oldest to newest.
  public func assess(_ samples: [ChatLanguageSample], reading: ReadingLanguages) -> ChatLanguageAssessment {
    let fromOthers = samples.filter { !$0.isOutgoing && $0.detection.outcome != .noLanguage }
    let detected = fromOthers.filter { $0.detection.language != nil }.suffix(configuration.window)
    let considered = detected.compactMap(\.detection.language)
    guard !considered.isEmpty else { return .none }

    let foreign = considered.filter { !reading.canRead($0) }
    guard !foreign.isEmpty else {
      return ChatLanguageAssessment(foreignLanguage: nil, foreignCount: 0, consideredCount: considered.count, suggestsTranslation: false)
    }

    // Most common foreign language; ties go to the most recent.
    var counts: [LanguageTag: Int] = [:]
    var lastSeen: [LanguageTag: Int] = [:]
    for (index, language) in foreign.enumerated() {
      counts[language, default: 0] += 1
      lastSeen[language] = index
    }
    let language = counts.max { ($0.value, lastSeen[$0.key]!) < ($1.value, lastSeen[$1.key]!) }!.key

    let isMajority = foreign.count * 2 > considered.count
    // A new chat: everything others wrote so far (short replies included) is under the minimum,
    // and every foreign message is conclusive.
    let isNewChatConclusive = fromOthers.count < configuration.minimumForeignMessages
      && detected.allSatisfy { reading.canRead($0.detection.language!) || $0.detection.isConclusive }

    return ChatLanguageAssessment(
      foreignLanguage: language,
      foreignCount: foreign.count,
      consideredCount: considered.count,
      suggestsTranslation: isMajority && (foreign.count >= configuration.minimumForeignMessages || isNewChatConclusive)
    )
  }
}
