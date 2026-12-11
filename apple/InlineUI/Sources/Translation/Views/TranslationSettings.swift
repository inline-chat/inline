import Foundation
import InlineTranslation
import Observation
import SwiftUI

/// Settings state for translation: the mode, the target, and the languages the user reads.
@MainActor
@Observable
public final class TranslationSettingsModel {
  public private(set) var mode: TranslationMode
  public private(set) var entries: [ReadingLanguageEntry]
  public private(set) var customTarget: LanguageTag?

  @ObservationIgnored private let reading: ReadingLanguagesStore
  @ObservationIgnored private let preferences: TranslationPreferencesStore
  @ObservationIgnored private nonisolated(unsafe) var tokens: [any NSObjectProtocol] = []

  public init(reading: ReadingLanguagesStore = .shared, preferences: TranslationPreferencesStore = .shared) {
    self.reading = reading
    self.preferences = preferences
    mode = preferences.mode
    entries = reading.entries
    customTarget = reading.customTarget
    for name in [ReadingLanguagesStore.didChangeNotification, TranslationPreferencesStore.didChangeNotification] {
      tokens.append(NotificationCenter.default.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
        MainActor.assumeIsolated { self?.reload() }
      })
    }
  }

  deinit {
    for token in tokens { NotificationCenter.default.removeObserver(token) }
  }

  /// The language used when the user hasn't picked one: the first system language.
  public var systemTarget: LanguageTag {
    reading.systemReadingLanguages.first ?? .english
  }

  /// The languages the user reads in one line: "English, Persian and 2 more".
  public var readableSummary: String {
    let names = entries.map { $0.language.localizedName() }
    guard names.count > 2 else { return names.formatted(.list(type: .and)) }
    return String(localized: "\(names[0]), \(names[1]) and \(names.count - 2) more")
  }

  /// Common languages the user doesn't read yet, by name.
  public var addableLanguages: [LanguageTag] {
    let readable = Set(entries.map(\.language))
    return LanguageTag.common
      .filter { !readable.contains($0) }
      .sorted { $0.localizedName().localizedStandardCompare($1.localizedName()) == .orderedAscending }
  }

  public func setMode(_ mode: TranslationMode) {
    preferences.setMode(mode)
  }

  public func setTarget(_ language: LanguageTag?) {
    reading.setCustomTarget(language)
  }

  public func add(_ language: LanguageTag) {
    reading.addChosenLanguage(language)
  }

  public func remove(_ entry: ReadingLanguageEntry) {
    reading.remove(entry)
  }

  /// Asks about every language and chat again.
  public func resetPrompts() {
    preferences.resetPrompts()
    TranslationAlertDismiss.shared.resetAllDismissStates()
  }

  /// Picks up system language changes made while the app was in the background.
  public func refresh() {
    reload()
  }

  private func reload() {
    mode = preferences.mode
    entries = reading.entries
    customTarget = reading.customTarget
  }
}

public extension TranslationMode {
  var title: LocalizedStringResource {
    switch self {
      case .off: "Off"
      case .suggest: "Suggest"
      case .automatic: "Automatic"
    }
  }

  var detail: LocalizedStringResource {
    switch self {
      case .off:
        "Translation stays in the chat menu."
      case .suggest:
        "Chats in languages you don't read show a translate button. Inline asks once per language."
      case .automatic:
        "Chats in languages you don't read are translated without asking. Turn it off in a chat to keep it off."
    }
  }
}

public extension ReadingLanguageSource {
  var title: LocalizedStringResource {
    switch self {
      case .target: "Translation language"
      case .system: "System"
      case .chosen: "Added"
      case .learned: "From your messages"
    }
  }
}

public struct TranslationModePicker: View {
  let model: TranslationSettingsModel

  public init(model: TranslationSettingsModel) {
    self.model = model
  }

  public var body: some View {
    Picker("Chats in Other Languages", selection: Binding(get: { model.mode }, set: { model.setMode($0) })) {
      ForEach(TranslationMode.allCases) { mode in
        Text(mode.title).tag(mode)
      }
    }
  }
}

public struct TranslationTargetPicker: View {
  let model: TranslationSettingsModel

  public init(model: TranslationSettingsModel) {
    self.model = model
  }

  public var body: some View {
    Picker("Translate Into", selection: Binding(get: { model.customTarget }, set: { model.setTarget($0) })) {
      Text("System (\(model.systemTarget.localizedName()))").tag(LanguageTag?.none)
      ForEach(LanguageTag.common.sorted { $0.localizedName() < $1.localizedName() }, id: \.self) { language in
        Text(language.localizedName()).tag(LanguageTag?.some(language))
      }
    }
  }
}

/// One row per readable language, with a way to remove the ones the user added or the app
/// learned, and a menu to add more.
public struct ReadableLanguagesRows: View {
  /// What languages you read do, and don't do.
  public static let footer: LocalizedStringResource =
    "Chats in these languages aren't suggested for translation. You can still turn it on in any chat."

  let model: TranslationSettingsModel

  public init(model: TranslationSettingsModel) {
    self.model = model
  }

  public var body: some View {
    ForEach(model.entries) { entry in
      HStack {
        Text(entry.language.localizedName())
        Spacer()
        Text(entry.source.title)
          .foregroundStyle(.secondary)
        if entry.source.isRemovable {
          Button {
            model.remove(entry)
          } label: {
            Image(systemName: "minus.circle.fill")
              .foregroundStyle(.red)
          }
          .buttonStyle(.borderless)
          .accessibilityLabel("Remove \(entry.language.localizedName())")
          .help("Remove")
        }
      }
    }

    Menu("Add Language") {
      ForEach(model.addableLanguages, id: \.self) { language in
        Button(language.localizedName()) { model.add(language) }
      }
    }
  }
}

#if os(macOS)
/// The languages the user reads, edited in a sheet from the Translation group in settings.
public struct ReadableLanguagesSheet: View {
  let model: TranslationSettingsModel
  @Environment(\.dismiss) private var dismiss
  @State private var didResetPrompts = false

  public init(model: TranslationSettingsModel) {
    self.model = model
  }

  public var body: some View {
    VStack(spacing: 0) {
      Form {
        Section {
          ReadableLanguagesRows(model: model)
        } header: {
          Text("Languages You Read")
        } footer: {
          Text(ReadableLanguagesRows.footer)
        }

        Section {
          Button("Ask Again About All Languages") {
            model.resetPrompts()
            didResetPrompts = true
          }
          .disabled(didResetPrompts)
        } footer: {
          Text("Brings back the translate prompt and the button in chats where you dismissed it.")
        }
      }
      .formStyle(.grouped)

      Divider()
      HStack {
        Spacer()
        Button("Done") { dismiss() }
          .keyboardShortcut(.defaultAction)
      }
      .padding(16)
    }
    .frame(width: 440, height: 460)
  }
}
#endif

/// The full translation settings page (iOS). macOS lays out the same parts in its settings form.
public struct TranslationSettingsView: View {
  @State private var model = TranslationSettingsModel()
  @State private var didResetPrompts = false

  public init() {}

  public var body: some View {
    Form {
      Section {
        TranslationModePicker(model: model)
        TranslationTargetPicker(model: model)
      } footer: {
        Text(model.mode.detail)
      }

      Section {
        ReadableLanguagesRows(model: model)
      } header: {
        Text("Languages You Read")
      } footer: {
        Text(ReadableLanguagesRows.footer)
      }

      Section {
        Button("Ask Again About All Languages") {
          model.resetPrompts()
          didResetPrompts = true
        }
        .disabled(didResetPrompts)
      }
    }
    .navigationTitle("Translation")
    .onAppear { model.refresh() }
  }
}
