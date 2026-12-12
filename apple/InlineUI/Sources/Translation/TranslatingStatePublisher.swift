import Combine
import InlineKit

/// Messages being translated right now, for the shimmer on their bubbles.
///
/// Main-actor and synchronous, so an add followed by a remove can never arrive out of order.
@MainActor
public final class TranslatingStatePublisher {
  public static let shared = TranslatingStatePublisher()

  public struct Item: Hashable, Sendable {
    public let messageId: Int64
    public let peerId: Peer

    public init(messageId: Int64, peerId: Peer) {
      self.messageId = messageId
      self.peerId = peerId
    }
  }

  public let publisher = CurrentValueSubject<Set<Item>, Never>([])

  private init() {}

  public func addBatch(messageIds: [Int64], peerId: Peer) {
    let updated = publisher.value.union(messageIds.map { Item(messageId: $0, peerId: peerId) })
    if updated != publisher.value { publisher.send(updated) }
  }

  public func removeBatch(messageIds: [Int64], peerId: Peer) {
    let updated = publisher.value.subtracting(messageIds.map { Item(messageId: $0, peerId: peerId) })
    if updated != publisher.value { publisher.send(updated) }
  }

  public func removeForPeer(peerId: Peer) {
    let updated = publisher.value.filter { $0.peerId != peerId }
    if updated != publisher.value { publisher.send(updated) }
  }

  public func isTranslating(messageId: Int64, peerId: Peer) -> Bool {
    publisher.value.contains(Item(messageId: messageId, peerId: peerId))
  }
}
