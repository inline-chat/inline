import Foundation
import InlineDotVoice
import InlineKit
import Observation

/// The app's one Dot voice call, and the chat it belongs to.
///
/// Prototype: debug builds only, offered in DMs with your own bots, since the
/// app can't tell a Dot bot from another yet. Call setup goes through the dev
/// relay (secret-sauce `2026-12-04-chatgpt-dots-voice-call-lab/dev_relay.py`),
/// which holds the ChatGPT token and calls your primary Dot.
@MainActor
@Observable
final class DotVoiceCallCenter {
  static let shared = DotVoiceCallCenter()

  private(set) var call: DotVoiceCall?
  private(set) var peer: Peer?

  static var isAvailable: Bool {
    #if DEBUG
    true
    #else
    false
    #endif
  }

  /// Override with `defaults write <bundle id> DotVoiceRelayURL http://127.0.0.1:9000`.
  private static var relayURL: URL {
    UserDefaults.standard.string(forKey: "DotVoiceRelayURL").flatMap(URL.init(string:))
      ?? URL(string: "http://127.0.0.1:8765")!
  }

  var isInCall: Bool { call?.state.phase.isActive == true }

  func call(for peer: Peer) -> DotVoiceCall? {
    self.peer == peer ? call : nil
  }

  func start(peer: Peer) {
    guard !isInCall else { return }
    let call = DotVoiceCall(signaler: DotVoiceLabSignaler(baseURL: Self.relayURL))
    self.call = call
    self.peer = peer
    Task { await call.start() }
  }

  func hangUp() {
    guard let call else { return }
    Task { await call.hangUp() }
  }

  /// Clears an ended call's bar.
  func dismiss() {
    guard !isInCall else { return }
    call = nil
    peer = nil
  }
}
