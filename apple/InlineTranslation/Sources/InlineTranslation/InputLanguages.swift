import Foundation
#if canImport(UIKit)
import UIKit
#elseif canImport(Carbon)
import Carbon
#endif

/// Languages of the keyboards the user has enabled. Someone with a Persian keyboard reads Persian.
public enum InputLanguages {
  /// Primary language of each enabled keyboard, in order, without non-languages like emoji.
  @MainActor
  public static func current() -> [String] {
    var seen = Set<String>()
    return primaryLanguages().filter { isLanguage($0) && seen.insert($0).inserted }
  }

  /// Posted by the system when the enabled keyboards change.
  public static var changeNotifications: [(center: NotificationCenter, name: Notification.Name)] {
    #if canImport(UIKit)
    [(NotificationCenter.default, UITextInputMode.currentInputModeDidChangeNotification)]
    #elseif canImport(Carbon)
    [(DistributedNotificationCenter.default(), Notification.Name(kTISNotifyEnabledKeyboardInputSourcesChanged as String))]
    #else
    []
    #endif
  }

  static func isLanguage(_ identifier: String) -> Bool {
    guard let code = Locale.Language(identifier: identifier).languageCode else { return false }
    return code.isISOLanguage && LanguageTag(identifier) != nil
  }

  @MainActor
  private static func primaryLanguages() -> [String] {
    #if canImport(UIKit)
    return UITextInputMode.activeInputModes.compactMap(\.primaryLanguage)
    #elseif canImport(Carbon)
    let filter = [kTISPropertyInputSourceCategory as String: kTISCategoryKeyboardInputSource as String] as CFDictionary
    guard let list = TISCreateInputSourceList(filter, false)?.takeRetainedValue() as? [TISInputSource] else {
      return []
    }
    return list.compactMap { source in
      guard let pointer = TISGetInputSourceProperty(source, kTISPropertyInputSourceLanguages) else { return nil }
      // The first language is the source's primary one; layouts like ABC list many more.
      let languages = Unmanaged<CFArray>.fromOpaque(pointer).takeUnretainedValue() as? [String]
      return languages?.first
    }
    #else
    return []
    #endif
  }
}
