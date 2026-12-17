import Foundation
import Testing
@testable import InlineTranslation

/// Scores the detector on hand-written hard cases (20+ languages, short replies, code,
/// Persian vs Arabic, mixed). Floors leave room for recognizer updates across OS versions;
/// a drop below them means detection got meaningfully worse.
///
/// Set `INLINE_TRANSLATION_EVAL_SET` to a JSONL file of the same shape to score a private
/// set (real messages stay out of the repository).
@Suite("Hard-case regression")
struct HardCaseRegressionTests {
  struct Case: Decodable {
    let id: String
    let text: String
    let lang: String
    let kind: String
    let accept: [String]
  }

  struct Score: CustomStringConvertible {
    var total = 0, correct = 0, wrongTranslate = 0, missedTranslate = 0, decisions = 0
    /// Conclusive detections (enough for a new chat's button) and how many named the wrong language.
    var conclusive = 0, conclusiveWrong = 0
    var misses: [String] = []
    var conclusiveMisses: [String] = []
    var accuracy: Double { Double(correct) / Double(max(total, 1)) }
    var decisionErrorRate: Double { Double(wrongTranslate + missedTranslate) / Double(max(decisions, 1)) }
    var description: String {
      String(format: "accuracy %.1f%% (%d/%d), decision errors %.1f%% (wrong %d, missed %d of %d), conclusive %d with %d wrong",
             accuracy * 100, correct, total, decisionErrorRate * 100, wrongTranslate, missedTranslate, decisions, conclusive, conclusiveWrong)
    }
  }

  static func load(_ url: URL) throws -> [Case] {
    try String(contentsOf: url, encoding: .utf8).split(separator: "\n").map {
      try JSONDecoder().decode(Case.self, from: Data($0.utf8))
    }
  }

  /// Languages Apple's recognizer can't name. It names a neighbor instead with full confidence
  /// (Tagalog and Malay read as Indonesian; Serbian Cyrillic as Bulgarian, Ukrainian or Kazakh),
  /// which no confidence bar can catch.
  static let unrecognized: Set<String> = ["tl", "ms", "sr"]

  static func score(_ cases: [Case], into target: LanguageTag) -> Score {
    let detector = TextLanguageDetector()
    var score = Score()
    for item in cases {
      let detection = detector.detect(item.text)
      let predicted = detection.language?.identifier ?? "und"
      score.total += 1
      if item.accept.contains(predicted) { score.correct += 1 } else { score.misses.append("\(item.id) \(item.lang)→\(predicted)") }
      if detection.isConclusive {
        score.conclusive += 1
        if !item.accept.contains(predicted), !unrecognized.contains(item.lang) {
          score.conclusiveWrong += 1
          score.conclusiveMisses.append("\(item.id) \(item.lang)→\(predicted) \(String(format: "%.3f", detection.confidence))")
        }
      }

      // Short replies are optional either way; everything else must be decided right.
      guard item.kind != "short", item.lang != "und" || item.kind != "short" else { continue }
      let truth = LanguageTag(item.lang).map { $0 != target } ?? false
      let decided = TranslationPolicy.shouldTranslate(detection, isOutgoing: false, into: target)
      score.decisions += 1
      if decided, !truth { score.wrongTranslate += 1 }
      if !decided, truth { score.missedTranslate += 1 }
    }
    return score
  }

  @Test("hand-written hard cases stay above the floor")
  func hardCases() throws {
    let url = try #require(Bundle.module.url(forResource: "hard-cases", withExtension: "jsonl", subdirectory: "Resources"))
    let cases = try Self.load(url)
    #expect(cases.count >= 130)

    let english = Self.score(cases, into: .english)
    let persian = Self.score(cases, into: .persian)
    print("hard cases, into English: \(english)")
    print("hard cases, into Persian: \(persian)")
    print("misses: \(english.misses.joined(separator: ", "))")

    // A conclusive detection can show a new chat's button on its own, so it must not be wrong.
    #expect(english.conclusiveWrong == 0, "\(english.conclusiveMisses)")
    #expect(english.accuracy >= 0.88, "\(english)")
    #expect(english.decisionErrorRate <= 0.08, "\(english)")
    #expect(persian.decisionErrorRate <= 0.08, "\(persian)")
  }

  /// A new chat's button can come from one conclusive message, so a conclusive detection must
  /// name the right language. First messages of work chats in 36 languages, with confusable
  /// neighbors (es/pt/ca/it, nl/de, sv/da/nb, cs/sk, ru/uk/bg, fa/ar/ur, zh/ja) and English
  /// written to trip the detector (foreign names, loanwords, quoted phrases, terse notes).
  @Test("conclusive first messages name the right language")
  func firstMessages() throws {
    let url = try #require(Bundle.module.url(forResource: "first-messages", withExtension: "jsonl", subdirectory: "Resources"))
    let cases = try Self.load(url)
    let score = Self.score(cases, into: .english)
    print("first messages: \(score)")
    #expect(score.conclusiveWrong == 0, "\(score.conclusiveMisses)")
    // Most first messages are long and clear enough to decide on.
    #expect(Double(score.conclusive) / Double(score.total) >= 0.75, "\(score)")
  }

  @Test("private evaluation set", .enabled(if: ProcessInfo.processInfo.environment["INLINE_TRANSLATION_EVAL_SET"] != nil))
  func privateSet() throws {
    let path = try #require(ProcessInfo.processInfo.environment["INLINE_TRANSLATION_EVAL_SET"])
    let cases = try Self.load(URL(fileURLWithPath: path))
    let english = Self.score(cases, into: .english)
    print("private set, into English: \(english)")
    print("conclusive misses: \(english.conclusiveMisses.joined(separator: ", "))")
    print("misses: \(english.misses.joined(separator: ", "))")
    print("private set, into Persian: \(Self.score(cases, into: .persian))")
  }
}
