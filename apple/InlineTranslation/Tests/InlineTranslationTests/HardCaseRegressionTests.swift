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
    var misses: [String] = []
    var accuracy: Double { Double(correct) / Double(max(total, 1)) }
    var decisionErrorRate: Double { Double(wrongTranslate + missedTranslate) / Double(max(decisions, 1)) }
    var description: String {
      String(format: "accuracy %.1f%% (%d/%d), decision errors %.1f%% (wrong %d, missed %d of %d)",
             accuracy * 100, correct, total, decisionErrorRate * 100, wrongTranslate, missedTranslate, decisions)
    }
  }

  static func load(_ url: URL) throws -> [Case] {
    try String(contentsOf: url, encoding: .utf8).split(separator: "\n").map {
      try JSONDecoder().decode(Case.self, from: Data($0.utf8))
    }
  }

  static func score(_ cases: [Case], reading: ReadingLanguages) -> Score {
    let detector = TextLanguageDetector()
    var score = Score()
    for item in cases {
      let detection = detector.detect(item.text)
      let predicted = detection.language?.identifier ?? "und"
      score.total += 1
      if item.accept.contains(predicted) { score.correct += 1 } else { score.misses.append("\(item.id) \(item.lang)→\(predicted)") }

      // Short replies are optional either way; everything else must be decided right.
      guard item.kind != "short", item.lang != "und" || item.kind != "short" else { continue }
      let truth = LanguageTag(item.lang).map { !reading.canRead($0) } ?? false
      let decided = TranslationPolicy.shouldTranslate(detection, isOutgoing: false, reading: reading)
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

    let english = Self.score(cases, reading: ReadingLanguages(target: .english))
    let bilingual = Self.score(cases, reading: ReadingLanguages(target: .english, readable: [.persian]))
    print("hard cases, English reader: \(english)")
    print("hard cases, English + Persian reader: \(bilingual)")
    print("misses: \(english.misses.joined(separator: ", "))")

    #expect(english.accuracy >= 0.88, "\(english)")
    #expect(english.decisionErrorRate <= 0.08, "\(english)")
    #expect(bilingual.decisionErrorRate <= 0.08, "\(bilingual)")
  }

  @Test("private evaluation set", .enabled(if: ProcessInfo.processInfo.environment["INLINE_TRANSLATION_EVAL_SET"] != nil))
  func privateSet() throws {
    let path = try #require(ProcessInfo.processInfo.environment["INLINE_TRANSLATION_EVAL_SET"])
    let cases = try Self.load(URL(fileURLWithPath: path))
    print("private set, English reader: \(Self.score(cases, reading: ReadingLanguages(target: .english)))")
    print("private set, English + Persian reader: \(Self.score(cases, reading: ReadingLanguages(target: .english, readable: [.persian])))")
  }
}
