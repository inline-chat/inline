/// Which messages to send for translation once a chat has translation on.
///
/// Languages the user reads decide only when translation is suggested or turned on by itself.
/// Once a chat has it on, every message from others that isn't already in the target language
/// is translated: someone who reads English but translates into Persian still wants an English
/// chat they turned translation on for in Persian.
public enum TranslationPolicy {
  /// Translate messages from others that aren't in `target`.
  ///
  /// Short or uncertain messages are translated only when written in a non-Latin script other
  /// than the target's (a reply in Persian script for an English target), so replies like
  /// "ممنون" still get translated but "ok" and "lol" never do.
  public static func shouldTranslate(_ detection: LanguageDetection, isOutgoing: Bool, into target: LanguageTag) -> Bool {
    guard !isOutgoing else { return false }
    switch detection.outcome {
      case let .detected(language):
        return language != target
      case .tooShort, .uncertain:
        guard let script = detection.script, script != .latin, script != .other else { return false }
        return script.family != target.script.family
      case .noLanguage:
        return false
    }
  }
}

private extension WritingScript {
  /// Japanese mixes kana with Han characters; treat them as one.
  var family: WritingScript { self == .kana ? .han : self }
}
