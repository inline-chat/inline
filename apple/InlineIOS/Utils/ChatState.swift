import Foundation
import InlineKit
import SwiftUI
import UIKit

/// Asks the composer open on `peer` to edit a message. The composer keeps the edit itself: it is never shared
/// or saved, so it ends with that composer, and no other window or later visit can send it.
@MainActor
struct ComposeEditRequest {
  static let notification = Notification.Name("ChatStateSetEditingCalled")

  let peer: Peer
  let messageId: Int64
  /// The window it was asked for in. Nil reaches every composer on screen for the chat.
  weak var scene: UIWindowScene?
}

@MainActor
final class ChatState: ObservableObject {
  static let shared = ChatState()

 public struct State {
    var replyingMessageId: Int64?
    var forwardContext: ForwardContext?
  }

  public struct ForwardContext: Codable {
    var fromPeerId: Peer
    var sourceChatId: Int64
    var messageIds: [Int64]
  }

  @Published var states: [Peer: State] = [:]
  @Published private(set) var currentPeer: Peer?

  private let defaults = UserDefaults.standard
  private let statesKey = "chatStates"
  private let currentPeerKey = "currentPeer"

  init() {
    loadPersistedState()
  }

  func setCurrentChat(peer: Peer) {
    if currentPeer != peer {
      currentPeer = peer
      if let encoded = try? JSONEncoder().encode(peer) {
        defaults.set(encoded, forKey: currentPeerKey)
      }
    }
  }

  func getState(peer: Peer) -> State {
    states[peer] ?? State()
  }

  func setReplyingMessageId(peer: Peer, id: Int64) {
    clearForwarding(peer: peer)
    var state = getState(peer: peer)
    state.replyingMessageId = id
    states[peer] = state

    NotificationCenter.default.post(
      name: .init("ChatStateSetReplyCalled"),
      object: nil,
      userInfo: ["messageId": id]
    )

    // Persist in BG
    Task(priority: .background) {
      persistStates()
    }
  }

  /// Replies to a message and starts that chat's composer with `markdown` quote lines.
  func quote(peer: Peer, id: Int64, markdown: String) {
    setReplyingMessageId(peer: peer, id: id)
    NotificationCenter.default.post(
      name: .init("ChatStateQuoteCalled"),
      object: nil,
      userInfo: ["peer": peer, "markdown": markdown]
    )
  }

  /// Starts editing a message in the chat's composer in `scene`'s window.
  func editMessage(peer: Peer, id: Int64, in scene: UIWindowScene?) {
    clearForwarding(peer: peer)
    NotificationCenter.default.post(
      name: ComposeEditRequest.notification,
      object: ComposeEditRequest(peer: peer, messageId: id, scene: scene)
    )
  }

  func clearReplyingMessageId(peer: Peer) {
    var state = getState(peer: peer)
    state.replyingMessageId = nil
    states[peer] = state
    NotificationCenter.default.post(name: .init("ChatStateClearReplyCalled"), object: nil)

    Task(priority: .background) {
      persistStates()
    }
  }

  /// Holds messages to forward for `peer`'s composer. `scene` is the window they were picked in.
  func setForwardingMessages(
    peer: Peer,
    fromPeerId: Peer,
    sourceChatId: Int64,
    messageIds: [Int64],
    in scene: UIWindowScene?
  ) {
    clearReplyingMessageId(peer: peer)
    var state = getState(peer: peer)
    state.forwardContext = ForwardContext(
      fromPeerId: fromPeerId,
      sourceChatId: sourceChatId,
      messageIds: messageIds
    )
    states[peer] = state

    NotificationCenter.default.post(
      name: .init("ChatStateSetForwardCalled"),
      object: scene,
      userInfo: ["peer": peer, "messageIds": messageIds]
    )

    Task(priority: .background) {
      persistStates()
    }
  }

  func clearForwarding(peer: Peer) {
    var state = getState(peer: peer)
    guard state.forwardContext != nil else { return }
    state.forwardContext = nil
    states[peer] = state
    NotificationCenter.default.post(name: .init("ChatStateClearForwardCalled"), object: nil)

    Task(priority: .background) {
      persistStates()
    }
  }

  private func persistStates() {
    let encoded = try? JSONEncoder().encode(states)
    defaults.set(encoded, forKey: statesKey)
  }

  private func loadPersistedState() {
    if let data = defaults.data(forKey: currentPeerKey),
       let decoded = try? JSONDecoder().decode(Peer.self, from: data)
    {
      currentPeer = decoded
    }

    if let data = defaults.data(forKey: statesKey),
       let decoded = try? JSONDecoder().decode([Peer: State].self, from: data)
    {
      states = decoded
    }
  }

  func reset() {
    states = [:]
    currentPeer = nil
    defaults.removeObject(forKey: statesKey)
    defaults.removeObject(forKey: currentPeerKey)
  }
}

// Make State codable for persistence
extension ChatState.State: Codable {}
