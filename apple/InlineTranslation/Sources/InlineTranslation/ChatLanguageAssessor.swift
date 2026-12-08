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

/// Decides when a chat warrants offering translation.
///
/// One stray message never does. It takes either several foreign messages making up a real
/// share of the recent conversation, or the latest messages from others all being foreign.
/// Only confident detections count; short replies, links and emoji are ignored.
public struct ChatLanguageAssessor: Sendable {
  public struct Configuration: Sendable, Hashable {
    /// Recent confident messages from others to look at.
    public var window = 20
    /// Foreign messages needed, together with `minimumForeignShare`.
    public var minimumForeignMessages = 3
    public var minimumForeignShare = 0.3
    /// Or: this many latest confident messages from others are all foreign.
    public var latestForeignRun = 2

    public init() {}
  }

  public let configuration: Configuration

  public init(configuration: Configuration = Configuration()) {
    self.configuration = configuration
  }

  /// - Parameter samples: messages oldest to newest.
  public func assess(_ samples: [ChatLanguageSample], reading: ReadingLanguages) -> ChatLanguageAssessment {
    let considered = samples
      .filter { !$0.isOutgoing }
      .compactMap(\.detection.language)
      .suffix(configuration.window)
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

    let share = Double(foreign.count) / Double(considered.count)
    let byShare = foreign.count >= configuration.minimumForeignMessages && share >= configuration.minimumForeignShare
    let run = configuration.latestForeignRun
    let byLatest = run > 0 && considered.count >= run && considered.suffix(run).allSatisfy { !reading.canRead($0) }

    return ChatLanguageAssessment(
      foreignLanguage: language,
      foreignCount: foreign.count,
      consideredCount: considered.count,
      suggestsTranslation: byShare || byLatest
    )
  }
}
