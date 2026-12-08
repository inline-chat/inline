import InlineKit
import InlineTranslation
import SwiftUI

/// Shown at most once per language, when a chat is mostly in a language the user doesn't read.
/// After that the toolbar button alone signals that translation is available.
///
/// "Translate" turns translation on for this chat. "I read Persian" adds the language to the
/// languages the user reads, so no chat in it is offered again. Closing it silences this chat.
public struct TranslationPrompt: View {
  var peer: Peer
  var action: (() -> Void)?

  @Environment(\.dismiss) private var dismiss
  private let language: LanguageTag?

  /// - Parameter action: shows more translation options; called when the label is tapped.
  public init(peer: Peer, action: (() -> Void)? = nil) {
    self.peer = peer
    self.action = action
    language = TranslationDetector.shared.assessment(for: peer)?.foreignLanguage
  }

  public var body: some View {
    HStack(spacing: 10) {
      Text(title)
        .fixedSize()
        .onTapGesture { action?() }

      Button("Translate") {
        TranslationState.shared.setTranslationEnabled(true, for: peer)
        dismiss()
      }
      #if os(macOS)
      .buttonStyle(.borderedProminent)
      .buttonBorderShape(.capsule)
      .controlSize(.small)
      #endif

      if let language {
        Button("I read \(language.localizedName())") {
          ReadingLanguagesStore.shared.addChosenLanguage(language)
          dismiss()
        }
        #if os(macOS)
        .buttonStyle(.bordered)
        .buttonBorderShape(.capsule)
        .controlSize(.small)
        #endif
      }

      #if os(macOS)
      dismissButton
      #endif
    }
    .onAppear {
      if let language { TranslationPreferencesStore.shared.markPrompted(language) }
    }
    .padding(.horizontal, 12)
    #if os(macOS)
      .padding(.vertical, 8)
    #else
      .padding(.vertical, 4)
    #endif
  }

  private var title: String {
    guard let language else { return String(localized: "Translation available") }
    return String(localized: "Messages in \(language.localizedName())")
  }

  /// "Not now" for this chat.
  @ViewBuilder var dismissButton: some View {
    Button {
      TranslationAlertDismiss.shared.dismissForPeer(peer)
      dismiss()
    } label: {
      Image(systemName: "xmark")
        .foregroundStyle(.secondary)
    }
    .buttonStyle(.plain)
    .focusable(false)
    .help("Don't suggest translation in this chat")
  }
}

#Preview {
  TranslationPrompt(peer: .user(id: 1))
}
