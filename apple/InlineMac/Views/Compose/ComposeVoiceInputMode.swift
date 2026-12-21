import Foundation

enum ComposeVoiceInputMode: String {
  case voiceMessage
  case transcribe

  private static let preferenceKey = "compose.voiceInputMode"

  static var selected: Self {
    get {
      return Self(rawValue: UserDefaults.standard.string(forKey: preferenceKey) ?? "") ?? .voiceMessage
    }
    set { UserDefaults.standard.set(newValue.rawValue, forKey: preferenceKey) }
  }

  var title: String { self == .voiceMessage ? String(localized: "Voice Message") : String(localized: "Transcribe") }
  var symbol: String { self == .voiceMessage ? "mic.fill" : "waveform" }
  var actionTitle: String { self == .voiceMessage ? String(localized: "Record voice message") : String(localized: "Start dictation") }
}
