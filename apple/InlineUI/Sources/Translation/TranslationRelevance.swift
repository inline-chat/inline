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

private struct TranslationRelevanceTracker: ViewModifier {
  let peer: Peer
  @Binding var isRelevant: Bool

  func body(content: Content) -> some View {
    content
      .onAppear(perform: refresh)
      .onChange(of: peer) { _, _ in refresh() }
      .onReceive(TranslationDetector.shared.needsTranslation) { event in
        if event.peer == peer { refresh() }
      }
      .onReceive(TranslationState.shared.subject) { event in
        if event.0 == peer { refresh() }
      }
      .onReceive(NotificationCenter.default.publisher(for: ReadingLanguagesStore.didChangeNotification).receive(on: DispatchQueue.main)) { _ in
        refresh()
      }
      .onReceive(NotificationCenter.default.publisher(for: TranslationPreferencesStore.didChangeNotification).receive(on: DispatchQueue.main)) { _ in
        refresh()
      }
      .onReceive(NotificationCenter.default.publisher(for: TranslationAlertDismiss.didChangeNotification)) { _ in
        refresh()
      }
  }

  private func refresh() {
    let relevant = TranslationRelevance.isRelevant(peer)
    if relevant != isRelevant { isRelevant = relevant }
  }
}

public extension View {
  /// Keeps `isRelevant` in step with `TranslationRelevance.isRelevant(peer)`.
  func trackingTranslationRelevance(for peer: Peer, isRelevant: Binding<Bool>) -> some View {
    modifier(TranslationRelevanceTracker(peer: peer, isRelevant: isRelevant))
  }
}
