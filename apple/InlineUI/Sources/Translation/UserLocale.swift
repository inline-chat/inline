import Combine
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

  /// Emits on the main queue whenever the translation target changes (a pick in settings or a
  /// chat's options, or a system language change when nothing was picked).
  public static var translationLanguageChanges: AnyPublisher<String, Never> {
    let store = ReadingLanguagesStore.shared
    return NotificationCenter.default.publisher(for: ReadingLanguagesStore.didChangeNotification, object: store)
      .map { _ in store.current.target.identifier }
      .prepend(store.current.target.identifier)
      .removeDuplicates()
      .dropFirst()
      .receive(on: DispatchQueue.main)
      .eraseToAnyPublisher()
  }
}
