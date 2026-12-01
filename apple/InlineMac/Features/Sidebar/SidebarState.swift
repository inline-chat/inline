import InlineKit
import Logger

@MainActor
final class SidebarState {
  static let shared = SidebarState()

  private init() {}

  /// Chats a keep is running for, and until when a finished keep counts: more keeps for them (a burst of sends) cost
  /// nothing, no task and no database read. Kept only briefly: membership also changes elsewhere (other devices).
  private var keeping: Set<Peer> = []
  private var keptUntil: [Peer: ContinuousClock.Instant] = [:]
  private static let keptFor: Duration = .seconds(3)

  func keepInSidebar(_ peer: Peer) {
    keepInSidebar([peer])
  }

  func keepReplyThreadInSidebar(parentPeer: Peer, threadPeer: Peer) {
    keepInSidebar([parentPeer, threadPeer])
  }

  private func keepInSidebar(_ peers: [Peer]) {
    guard AppSettings.shared.sidebarAsInbox else { return }
    for peer in peers {
      SidebarCleanup.shared.markOpened(peer)
    }
    let now = ContinuousClock.now
    if peers.allSatisfy({ keeping.contains($0) || keptUntil[$0].map { now < $0 } == true }) { return }
    keeping.formUnion(peers)

    Task {
      defer { keeping.subtract(peers) }
      // Preserve parent-before-reply ordering. A reply should never be made
      // durable in the Inbox while its semantic parent promotion is still
      // an independent fire-and-forget task.
      for peer in peers {
        do {
          try await InboxMembershipService.shared.keep(peer: peer)
          let now = ContinuousClock.now
          if keptUntil.count > 64 { keptUntil = keptUntil.filter { now < $0.value } }
          keptUntil[peer] = now + Self.keptFor
        } catch {
          // Background bookkeeping for the Inbox; the user action that
          // triggered it (send, open reply) is unaffected, so this stays out
          // of the UI.
          Log.shared.error("Failed to keep chat in sidebar (peer: \(peer), reason: \(error))", error: error)
          return
        }
      }
    }
  }
}
