import Foundation
@_exported import InlineTranslation

/// The translation target, backed by `ReadingLanguagesStore`.
public enum UserLocale {
  /// The language messages are translated into: the user's pick, else the first system language.
  public static func getCurrentLanguage() -> String {
    ReadingLanguagesStore.shared.current.target.identifier
  }

  /// The user's translation pick, if any.
  public static func getPreferredTranslationLanguage() -> String? {
    ReadingLanguagesStore.shared.customTarget?.identifier
  }

  public static func setPreferredTranslationLanguage(_ languageCode: String?) {
    ReadingLanguagesStore.shared.setCustomTarget(languageCode.flatMap(LanguageTag.init))
  }
}
