import Foundation
import Synchronization

/// The language messages are translated into, and every language the user reads.
public struct ReadingLanguages: Sendable, Hashable {
  /// Translation target.
  public let target: LanguageTag
  /// Languages that never need translating. Always contains `target`.
  public let readable: Set<LanguageTag>

  public init(target: LanguageTag, readable: Set<LanguageTag> = []) {
    self.target = target
    self.readable = readable.union([target])
  }

  public func canRead(_ language: LanguageTag) -> Bool {
    readable.contains(language)
  }
}

/// Where the user's languages come from, persisted per device.
///
/// Readable languages are the translation target, every language in the system's preferred
/// languages and languages the user added, minus any the user removed. Nothing is inferred
/// from what the user writes, so the list only changes when the user or the system changes it.
/// Removing a system language is how someone with an English system who wants English chats
/// translated says so.
///
/// Enabled keyboards deliberately don't count: nearly everyone has an English keyboard, and
/// having one says nothing about whether they want English chats translated.
public final class ReadingLanguagesStore: @unchecked Sendable {
  public static let shared = ReadingLanguagesStore()

  /// Posted after any change, on the thread that made it. Observe with `queue: .main` for UI.
  public static let didChangeNotification = Notification.Name("InlineTranslation.ReadingLanguagesDidChange")

  private let defaults: UserDefaults
  private let systemLanguages: @Sendable () -> [String]
  private let state: Mutex<State>
  /// Set once in init, removed in deinit.
  private nonisolated(unsafe) var observers: [(center: NotificationCenter, token: any NSObjectProtocol)] = []

  private struct State {
    var customTarget: LanguageTag?
    var chosen: Set<LanguageTag>
    /// Languages the user removed: not taken from the system again until chosen.
    var ignored: Set<LanguageTag>
    var cached: ReadingLanguages?
  }

  // `preferred_translation_language` predates this store; keep reading it so existing choices carry over.
  enum Keys {
    static let customTarget = "preferred_translation_language"
    static let chosen = "translation.readable_languages"
    /// Counts from the removed learn-from-messages version, cleared on launch.
    static let legacyWritten = "translation.written_language_messages"
    static let ignored = "translation.ignored_learned_languages"
  }

  public init(
    defaults: UserDefaults = .standard,
    systemLanguages: @escaping @Sendable () -> [String] = { Locale.preferredLanguages }
  ) {
    self.defaults = defaults
    self.systemLanguages = systemLanguages
    let customTarget = defaults.string(forKey: Keys.customTarget).flatMap(LanguageTag.init)
    let chosen = Set((defaults.stringArray(forKey: Keys.chosen) ?? []).compactMap(LanguageTag.init))
    defaults.removeObject(forKey: Keys.legacyWritten)
    let ignored = Set((defaults.stringArray(forKey: Keys.ignored) ?? []).compactMap(LanguageTag.init))
    state = Mutex(State(customTarget: customTarget, chosen: chosen, ignored: ignored))
    // System languages can change while the app runs.
    let locale = NotificationCenter.default.addObserver(
      forName: NSLocale.currentLocaleDidChangeNotification, object: nil, queue: nil
    ) { [weak self] _ in
      self?.state.withLock { $0.cached = nil }
      self?.notify()
    }
    observers = [(NotificationCenter.default, locale)]
  }

  deinit {
    for observer in observers {
      observer.center.removeObserver(observer.token)
    }
  }

  /// The current languages. Cheap: cached until something changes.
  public var current: ReadingLanguages {
    state.withLock { state in
      if let cached = state.cached { return cached }
      let value = compute(state)
      state.cached = value
      return value
    }
  }

  /// The target the user picked, if any; otherwise the first system language is used.
  public var customTarget: LanguageTag? {
    state.withLock(\.customTarget)
  }

  /// Languages the user marked as readable.
  public var chosenLanguages: Set<LanguageTag> {
    state.withLock(\.chosen)
  }

  /// Languages from the system settings, normalized, in order.
  public var systemReadingLanguages: [LanguageTag] {
    var seen = Set<LanguageTag>()
    return systemLanguages().compactMap(LanguageTag.init).filter { seen.insert($0).inserted }
  }

  public func setCustomTarget(_ language: LanguageTag?) {
    update { $0.customTarget = language } persist: { defaults, state in
      defaults.set(state.customTarget?.identifier, forKey: Keys.customTarget)
    }
  }

  /// "I read this language."
  public func addChosenLanguage(_ language: LanguageTag) {
    update {
      $0.chosen.insert(language)
      $0.ignored.remove(language)
    } persist: { defaults, state in
      defaults.set(state.chosen.map(\.identifier).sorted(), forKey: Keys.chosen)
      defaults.set(state.ignored.map(\.identifier).sorted(), forKey: Keys.ignored)
    }
  }

  /// "I don't read this language": whether it came from the system or the user.
  /// It stays unreadable until the user adds it again. The target is always readable.
  public func removeLanguage(_ language: LanguageTag) {
    update {
      $0.chosen.remove(language)
      $0.ignored.insert(language)
    } persist: { defaults, state in
      defaults.set(state.chosen.map(\.identifier).sorted(), forKey: Keys.chosen)
      defaults.set(state.ignored.map(\.identifier).sorted(), forKey: Keys.ignored)
    }
  }

  // MARK: - Private

  private func compute(_ state: State) -> ReadingLanguages {
    let system = systemReadingLanguages
    let target = state.customTarget ?? system.first ?? .english
    let fromSystem = Set(system).subtracting(state.ignored)
    return ReadingLanguages(target: target, readable: fromSystem.union(state.chosen))
  }

  private func update(_ change: (inout State) -> Void, persist: (UserDefaults, State) -> Void) {
    let snapshot = state.withLock { state -> State in
      change(&state)
      state.cached = nil
      return state
    }
    persist(defaults, snapshot)
    notify()
  }

  private func notify() {
    NotificationCenter.default.post(name: Self.didChangeNotification, object: self)
  }
}
