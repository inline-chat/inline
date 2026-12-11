import Combine
import InlineKit
import InlineTranslation
import SwiftUI

/// Whether a chat's translate control belongs in the toolbar: translation is on, or the chat
/// is mostly in a language the user doesn't read (unless translation suggestions are off or
/// the user dismissed translation in that chat). Everywhere else it stays in the chat menu.
@MainActor
public enum TranslationRelevance {
  public static func isRelevant(_ peer: Peer) -> Bool {
    let detector = TranslationDetector.shared
    return ChatTranslationSuggestion.showsButton(for: detector.assessment(for: peer), context: detector.context(for: peer))
  }
}

/// The button can arrive while a chat is open (it turned foreign, or translation was turned on)
/// but only leaves when the chat is opened again. It never vanishes under the pointer after
/// "Show Original", and never flickers as a bilingual conversation goes back and forth.
private struct TranslationRelevanceTracker: ViewModifier {
  let peer: Peer
  @Binding var isRelevant: Bool

  func body(content: Content) -> some View {
    content
      .onAppear(perform: reset)
      .onChange(of: peer) { _, _ in reset() }
      .onReceive(TranslationDetector.shared.needsTranslation) { event in
        if event.peer == peer { promote() }
      }
      .onReceive(TranslationState.shared.subject) { event in
        if event.0 == peer { promote() }
      }
  }

  private func reset() {
    let relevant = TranslationRelevance.isRelevant(peer)
    if relevant != isRelevant { isRelevant = relevant }
  }

  private func promote() {
    if !isRelevant, TranslationRelevance.isRelevant(peer) { isRelevant = true }
  }
}

public extension View {
  /// Keeps `isRelevant` in step with `TranslationRelevance.isRelevant(peer)`: set on open,
  /// only turned on while the chat stays open.
  func trackingTranslationRelevance(for peer: Peer, isRelevant: Binding<Bool>) -> some View {
    modifier(TranslationRelevanceTracker(peer: peer, isRelevant: isRelevant))
  }
}
