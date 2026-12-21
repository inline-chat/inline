import Foundation
#if canImport(Carbon)
import Carbon
#endif
#if canImport(UIKit)
import UIKit
#endif

/// The languages the user speaks, likeliest first, as ISO 639-1 codes: Inline's translation language, then
/// keyboards, then the system's preferred languages. Engines keep what they write (tinyasr), and
/// `SpeechLanguageDetector` picks among them per recording.
public enum SpeechLanguages {
  /// Safe to read anywhere. Starts from the preferred languages; `refresh()` adds the rest.
  nonisolated(unsafe) public private(set) static var current: [String] = codes(from: Locale.preferredLanguages)

  /// Re-reads every source. Main thread only: Text Input Sources and `UITextInputMode` require it. Cheap; call it
  /// when dictation starts and when the dictation menu opens.
  @MainActor public static func refresh() {
    current = codes(from: [translationLanguage].compactMap(\.self) + keyboardLanguages() + Locale.preferredLanguages)
  }

  /// "fa-IR", "zh-Hans", "en" → "fa", "zh", "en"; each once, in order.
  public static func codes(from identifiers: [String]) -> [String] {
    var codes: [String] = []
    for identifier in identifiers {
      guard let code = Locale(identifier: identifier).language.languageCode?.identifier.lowercased(),
            !codes.contains(code) else { continue }
      codes.append(code)
    }
    return codes
  }

  /// The language the user reads translations in (Settings, `UserLocale` in InlineUI, same key): someone who
  /// asks for messages in a language speaks it.
  static var translationLanguage: String? {
    UserDefaults.standard.string(forKey: "preferred_translation_language")
  }

  @MainActor static func keyboardLanguages() -> [String] {
    #if canImport(Carbon)
    let filter = [kTISPropertyInputSourceCategory as String: kTISCategoryKeyboardInputSource as String] as CFDictionary
    guard let sources = TISCreateInputSourceList(filter, false)?.takeRetainedValue() as? [TISInputSource] else {
      return []
    }
    return sources.flatMap { source -> [String] in
      guard let pointer = TISGetInputSourceProperty(source, kTISPropertyInputSourceLanguages) else { return [] }
      return (Unmanaged<CFArray>.fromOpaque(pointer).takeUnretainedValue() as? [String]) ?? []
    }
    #elseif canImport(UIKit)
    return UITextInputMode.activeInputModes.compactMap(\.primaryLanguage)
    #else
    return []
    #endif
  }
}
