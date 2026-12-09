import Foundation
@_exported import InlineTranslation

/// The translation target, backed by `ReadingLanguagesStore`.
public enum UserLocale {
  public static func getCurrentLocale() -> String {
    Locale.current.identifier
  }

  /// The language messages are translated into: the user's pick, else the first system language.
  public static func getCurrentLanguage() -> String {
    ReadingLanguagesStore.shared.current.target.identifier
  }

  public static func getCurrentRegion() -> String {
    Locale.current.region?.identifier ?? "US"
  }

  /// The first system language, ignoring the user's translation pick.
  public static func getPreferredLanguage() -> String {
    ReadingLanguagesStore.shared.systemReadingLanguages.first?.identifier ?? LanguageTag.english.identifier
  }

  public static func getCurrentLocaleInfo() -> (language: String, region: String) {
    (getCurrentLanguage(), getCurrentRegion())
  }

  /// The user's translation pick, if any.
  public static func getPreferredTranslationLanguage() -> String? {
    ReadingLanguagesStore.shared.customTarget?.identifier
  }

  public static func setPreferredTranslationLanguage(_ languageCode: String?) {
    ReadingLanguagesStore.shared.setCustomTarget(languageCode.flatMap(LanguageTag.init))
  }

  public static func getSystemLanguage() -> String {
    getPreferredLanguage()
  }
}
