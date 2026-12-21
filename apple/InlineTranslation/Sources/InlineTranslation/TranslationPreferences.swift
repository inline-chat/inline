import Foundation
import Synchronization

/// How much the app does on its own when a chat is in a language the user doesn't read.
public enum TranslationMode: String, Sendable, Codable, CaseIterable, Identifiable {
  /// Never suggests translation; it stays in the chat menu.
  case off
  /// Shows the translate button and asks once per language.
  case suggest
  /// Turns translation on for such chats without asking.
  case automatic

  public var id: String { rawValue }
}

/// Per-device translation preferences: the mode, which languages were already offered, and
/// which chats were turned on automatically (so turning one off again sticks).
public final class TranslationPreferencesStore: @unchecked Sendable {
  public static let shared = TranslationPreferencesStore()

  /// Posted after any change, on the thread that made it.
  public static let didChangeNotification = Notification.Name("InlineTranslation.TranslationPreferencesDidChange")

  /// Chats remembered as automatically enabled. Oldest are dropped past this.
  static let autoEnabledLimit = 500

  private let defaults: UserDefaults
  private let state: Mutex<State>

  private struct State {
    var mode: TranslationMode
    var prompted: Set<LanguageTag>
    /// Oldest first.
    var autoEnabled: [String]
  }

  enum Keys {
    static let mode = "translation.mode"
    static let prompted = "translation.prompted_languages"
    static let autoEnabled = "translation.auto_enabled_chats"
  }

  public init(defaults: UserDefaults = .standard) {
    self.defaults = defaults
    let mode = defaults.string(forKey: Keys.mode).flatMap(TranslationMode.init(rawValue:)) ?? .suggest
    let prompted = Set((defaults.stringArray(forKey: Keys.prompted) ?? []).compactMap(LanguageTag.init))
    let autoEnabled = defaults.stringArray(forKey: Keys.autoEnabled) ?? []
    state = Mutex(State(mode: mode, prompted: prompted, autoEnabled: autoEnabled))
  }

  public var mode: TranslationMode {
    state.withLock(\.mode)
  }

  /// Languages the user was already asked about. Each is asked at most once.
  public var promptedLanguages: Set<LanguageTag> {
    state.withLock(\.prompted)
  }

  public func wasAutoEnabled(chat: String) -> Bool {
    state.withLock { $0.autoEnabled.contains(chat) }
  }

  public func setMode(_ mode: TranslationMode) {
    let changed = state.withLock { state -> Bool in
      guard state.mode != mode else { return false }
      state.mode = mode
      return true
    }
    guard changed else { return }
    defaults.set(mode.rawValue, forKey: Keys.mode)
    notify()
  }

  public func markPrompted(_ language: LanguageTag) {
    let prompted = state.withLock { state -> Set<LanguageTag>? in
      state.prompted.insert(language).inserted ? state.prompted : nil
    }
    guard let prompted else { return }
    defaults.set(prompted.map(\.identifier).sorted(), forKey: Keys.prompted)
    notify()
  }

  /// Remembers that automatic mode turned translation on for `chat`, so it never does again.
  public func markAutoEnabled(chat: String) {
    let list = state.withLock { state -> [String]? in
      guard !state.autoEnabled.contains(chat) else { return nil }
      state.autoEnabled.append(chat)
      if state.autoEnabled.count > Self.autoEnabledLimit {
        state.autoEnabled.removeFirst(state.autoEnabled.count - Self.autoEnabledLimit)
      }
      return state.autoEnabled
    }
    guard let list else { return }
    defaults.set(list, forKey: Keys.autoEnabled)
  }

  /// Asks about every language again.
  public func resetPrompts() {
    state.withLock { $0.prompted = [] }
    defaults.removeObject(forKey: Keys.prompted)
    notify()
  }

  private func notify() {
    NotificationCenter.default.post(name: Self.didChangeNotification, object: self)
  }
}
