import Foundation
import Synchronization

/// Sends the user cancelled after they may already have reached the server.
///
/// Once a send has been dispatched, the queue can only detach from it, so the server may still
/// create the message. Its message id update finds the send here: the message is then deleted on
/// the server, and its own new message update is kept out of the local store.
///
/// The queue goes on with such a send after the app was quit, so this is remembered as well.
final class CancelledSends: Sendable {
  static let shared = CancelledSends(defaults: .standard)

  struct Target: Codable, Sendable {
    let chatId: Int64
    let peerId: Peer
  }

  private struct Landed: Hashable {
    let chatId: Int64
    let messageId: Int64
  }

  private struct Pending: Codable {
    let target: Target
    let cancelledAt: Date
  }

  private struct State {
    var pending: [Int64: Pending] = [:]
    var landed: Set<Landed> = []
  }

  private static let key = "cancelledSends"
  /// Nothing goes on trying to send for this long.
  private static let lifetime: TimeInterval = 30 * 24 * 60 * 60

  private let state: Mutex<State>
  /// Safe to use from any thread, though not marked so.
  private nonisolated(unsafe) let defaults: UserDefaults

  init(defaults: UserDefaults) {
    self.defaults = defaults
    let saved = defaults.data(forKey: Self.key).flatMap { try? JSONDecoder().decode([Int64: Pending].self, from: $0) }
    state = Mutex(State(pending: saved ?? [:]))
  }

  func record(randomId: Int64, chatId: Int64, peerId: Peer) {
    let now = Date()
    state.withLock { state in
      state.pending = state.pending.filter { now.timeIntervalSince($0.value.cancelledAt) < Self.lifetime }
      state.pending[randomId] = Pending(target: Target(chatId: chatId, peerId: peerId), cancelledAt: now)
      save(state.pending)
    }
  }

  /// The chat a cancelled send landed in, or nil when `randomId` wasn't cancelled.
  func land(randomId: Int64, messageId: Int64) -> Target? {
    state.withLock { state in
      guard let target = state.pending.removeValue(forKey: randomId)?.target else { return nil }
      save(state.pending)
      state.landed.insert(Landed(chatId: target.chatId, messageId: messageId))
      return target
    }
  }

  func isLanded(chatId: Int64, messageId: Int64) -> Bool {
    state.withLock { $0.landed.contains(Landed(chatId: chatId, messageId: messageId)) }
  }

  private func save(_ pending: [Int64: Pending]) {
    defaults.set(try? JSONEncoder().encode(pending), forKey: Self.key)
  }
}
