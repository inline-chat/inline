import Foundation
import NaturalLanguage

/// The language of one piece of text, or why there isn't one.
public struct LanguageDetection: Sendable, Hashable {
  public enum Outcome: Sendable, Hashable {
    /// A confident language.
    case detected(LanguageTag)
    /// No letters after removing code, links and emoji.
    case noLanguage
    /// Too few words to judge ("ok", "merci", "好的").
    case tooShort
    /// Long enough, but no language reached the confidence bar.
    case uncertain
  }

  public let outcome: Outcome
  /// Confidence of the detected language, or of the best guess when uncertain.
  public let confidence: Double
  /// The script with the most letters, when there are letters.
  public let script: WritingScript?
  /// Detected, near certain and long enough to decide on its own (a chat's first message).
  public let isConclusive: Bool

  public init(outcome: Outcome, confidence: Double = 0, script: WritingScript? = nil, isConclusive: Bool = false) {
    self.outcome = outcome
    self.confidence = confidence
    self.script = script
    self.isConclusive = isConclusive
  }

  /// The detected language, when confident.
  public var language: LanguageTag? {
    if case let .detected(tag) = outcome { return tag }
    return nil
  }
}

/// Detects the language of chat messages with Apple's on-device recognizer, tuned for chat:
/// no language restrictions, a minimum length, a confidence bar, and script rules where the
/// recognizer is weak (Persian vs Arabic and Urdu, Japanese kana, Korean Hangul, Chinese).
///
/// Stateless and safe to call from any thread; each call takes a fraction of a millisecond.
public struct TextLanguageDetector: Sendable {
  public struct Configuration: Sendable, Hashable {
    /// Non-CJK text needs this many words...
    public var minimumWords = 3
    /// ...and this many letters.
    public var minimumLetters = 10
    /// Chinese, Japanese or Korean text needs this many characters.
    public var minimumCJKCharacters = 4
    /// Below this, the result is `.uncertain`.
    public var minimumConfidence = 0.8
    /// A conclusive detection needs this confidence...
    public var conclusiveConfidence = 0.95
    /// ...and this many words (non-CJK)...
    public var conclusiveWords = 6
    /// ...or Chinese, Japanese or Korean characters.
    public var conclusiveCJKCharacters = 8

    public init() {}
  }

  public let configuration: Configuration

  public init(configuration: Configuration = Configuration()) {
    self.configuration = configuration
  }

  public func detect(_ text: String) -> LanguageDetection {
    detect(PreparedText(text))
  }

  public func detect(_ prepared: PreparedText) -> LanguageDetection {
    guard prepared.letterCount > 0, let script = prepared.dominantScript else {
      return LanguageDetection(outcome: .noLanguage)
    }

    let cjk = prepared.cjkLetterCount
    if cjk * 2 >= prepared.letterCount {
      guard cjk >= configuration.minimumCJKCharacters else {
        return LanguageDetection(outcome: .tooShort, script: script)
      }
      return detectCJK(prepared, script: script)
    }

    guard prepared.wordCount >= configuration.minimumWords, prepared.letterCount >= configuration.minimumLetters else {
      return LanguageDetection(outcome: .tooShort, script: script)
    }

    let hypotheses = Self.hypotheses(for: prepared.text)
    guard var (best, confidence) = hypotheses.max(by: { $0.value < $1.value }) else {
      return LanguageDetection(outcome: .uncertain, script: script)
    }

    if script == .arabic, let persian = persianOverride(prepared, hypotheses: hypotheses) {
      (best, confidence) = persian
    }
    return result(best, confidence: confidence, prepared: prepared, script: script)
  }

  // MARK: - Script rules

  /// Apple's recognizer calls casual Persian Urdu or Arabic. Persian has letters Arabic lacks
  /// (پ چ ژ گ, and the Persian forms of ک and ی), and Urdu and Pashto have letters Persian lacks.
  private func persianOverride(_ prepared: PreparedText, hypotheses: [String: Double]) -> (String, Double)? {
    let scalars = prepared.text.unicodeScalars
    guard scalars.contains(where: { Self.persianLetters.contains($0) }),
          !scalars.contains(where: { Self.urduOrPashtoLetters.contains($0) })
    else { return nil }
    // Arabic-script confusion: credit Persian with the mass the recognizer split between them.
    let mass = ["fa", "ar", "ur", "ps"].reduce(0) { $0 + (hypotheses[$1] ?? 0) }
    return ("fa", mass)
  }

  private func detectCJK(_ prepared: PreparedText, script: WritingScript) -> LanguageDetection {
    if prepared.count(.hangul) * 2 >= prepared.cjkLetterCount {
      return result("ko", confidence: 1, prepared: prepared, script: .hangul)
    }
    if prepared.count(.kana) > 0 {
      return result("ja", confidence: 1, prepared: prepared, script: .kana)
    }
    // Han only: Chinese unless the recognizer is sure it's Japanese kanji.
    let hypotheses = Self.hypotheses(for: prepared.text)
    let hans = hypotheses["zh-Hans"] ?? 0, hant = hypotheses["zh-Hant"] ?? 0, ja = hypotheses["ja"] ?? 0
    if ja > hans + hant {
      return result("ja", confidence: ja, prepared: prepared, script: script)
    }
    return result(hant > hans ? "zh-Hant" : "zh-Hans", confidence: hans + hant, prepared: prepared, script: script)
  }

  private func result(_ code: String, confidence: Double, prepared: PreparedText, script: WritingScript) -> LanguageDetection {
    guard confidence >= configuration.minimumConfidence, let tag = LanguageTag(code) else {
      return LanguageDetection(outcome: .uncertain, confidence: confidence, script: script)
    }
    let isLongEnough = script.isCJK
      ? prepared.cjkLetterCount >= configuration.conclusiveCJKCharacters
      : prepared.wordCount >= configuration.conclusiveWords
    let isConclusive = confidence >= configuration.conclusiveConfidence && isLongEnough
    return LanguageDetection(outcome: .detected(tag), confidence: confidence, script: script, isConclusive: isConclusive)
  }

  private static func hypotheses(for text: String) -> [String: Double] {
    let recognizer = NLLanguageRecognizer()
    recognizer.processString(text)
    var out: [String: Double] = [:]
    for (language, probability) in recognizer.languageHypotheses(withMaximum: 5) {
      out[language.rawValue] = probability
    }
    return out
  }

  private static let persianLetters: Set<Unicode.Scalar> = ["\u{067E}", "\u{0686}", "\u{0698}", "\u{06AF}", "\u{06A9}", "\u{06CC}"]
  // Urdu ٹ ڈ ڑ ں ے ھ, Pashto ټ ډ ړ ښ ږ ځ څ.
  private static let urduOrPashtoLetters: Set<Unicode.Scalar> = [
    "\u{0679}", "\u{0688}", "\u{0691}", "\u{06BA}", "\u{06D2}", "\u{06BE}",
    "\u{067C}", "\u{0689}", "\u{0693}", "\u{069A}", "\u{0696}", "\u{0681}", "\u{0685}",
  ]
}
