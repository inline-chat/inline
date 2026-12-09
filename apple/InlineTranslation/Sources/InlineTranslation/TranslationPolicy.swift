/// Which messages to send for translation once a chat has translation on.
public enum TranslationPolicy {
  /// Translate messages from others in a language the user doesn't read.
  ///
  /// Short or uncertain messages are translated only when written in a script the user
  /// reads no language of (a reply in Persian script for an English and German reader),
  /// so replies like "ممنون" still get translated but "ok" and "lol" never do.
  public static func shouldTranslate(_ detection: LanguageDetection, isOutgoing: Bool, reading: ReadingLanguages) -> Bool {
    guard !isOutgoing else { return false }
    switch detection.outcome {
      case let .detected(language):
        return !reading.canRead(language)
      case .tooShort, .uncertain:
        guard let script = detection.script, script != .latin, script != .other else { return false }
        return !reading.readsScript(script)
      case .noLanguage:
        return false
    }
  }
}
