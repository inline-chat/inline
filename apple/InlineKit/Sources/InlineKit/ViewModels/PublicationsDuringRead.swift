import Foundation

/// What was published about a chat while some of its rows were being read from the database.
///
/// A read shows the database at one moment, and live changes keep arriving while it runs. They reach
/// the rows on screen as usual; `applying(to:)` gives the rows being read the same changes, so neither
/// has to wait for, or start over because of, the other.
struct PublicationsDuringRead {
  private var rows: [Int64: FullMessage] = [:]
  private var deletedMessageIDs: Set<Int64> = []
  private var laterChanges: [LaterChange] = []
  /// Rows published as new, by `FullMessage.id`.
  private(set) var addedIDs: Set<Int64> = []
  /// The database changed in a way only a read can tell, maybe after this one read.
  private(set) var reloadWasRequested = false
  private(set) var coverageChanged = false

  /// Changes that name many rows at once. They apply in the order they were published.
  private enum LaterChange {
    case pins(MessagesPublisher.PinnedMessagesChange)
    case acknowledgements([AcknowledgementProjection])
  }

  mutating func record(_ update: MessagesPublisher.UpdateType, for peer: Peer) {
    switch update {
      case let .add(change) where change.peer == peer:
        for message in change.messages {
          rows[message.id] = message
          addedIDs.insert(message.id)
          deletedMessageIDs.remove(message.message.messageId)
        }
      case let .update(change) where change.peer == peer:
        rows[change.message.id] = change.message
      case let .delete(change) where change.peer == peer:
        deletedMessageIDs.formUnion(change.messageIds)
      case let .pinnedMessages(change):
        laterChanges.append(.pins(change))
      case let .acknowledgements(change) where change.peer == peer:
        laterChanges.append(.acknowledgements(change.projections))
      case let .reload(changedPeer, _) where changedPeer == peer:
        reloadWasRequested = true
      case let .historyCoverageChanged(changedPeer) where changedPeer == peer:
        coverageChanged = true
      default:
        break
    }
  }

  /// The rows a read returned, as they are after these changes. Rows it did not return are left out:
  /// whether a new message belongs in a window is the window's decision.
  func applying(to read: [FullMessage], currentUserId: Int64?) -> [FullMessage] {
    read.compactMap { row in
      var message = row
      if let published = rows[row.id], !Self.isStale(published, comparedTo: row) { message = published }
      guard !deletedMessageIDs.contains(row.message.messageId),
            !deletedMessageIDs.contains(message.message.messageId)
      else { return nil }
      for change in laterChanges {
        switch change {
          case let .pins(pins):
            pins.apply(to: &message)
          case let .acknowledgements(projections):
            for projection in projections {
              message.applyAcknowledgement(projection, currentUserId: currentUserId)
            }
        }
      }
      return message
    }
  }

  /// Whether a row reads differently than it was published, at the same revision. Reactions and silent
  /// catch-up writes leave the revision as it was, so either can be the older one: only reading again tells.
  func disagrees(with read: [FullMessage]) -> Bool {
    read.contains { row in
      guard let published = rows[row.id] else { return false }
      return published.message.rev == row.message.rev && published != row
        && (published.message.messageId > 0) == (row.message.messageId > 0)
    }
  }

  /// Whether a row the window doesn't show was added, changed or deleted. It may be the next one past an edge.
  func touchesRows(outside window: [Int64: FullMessage]) -> Bool {
    !deletedMessageIDs.isEmpty || rows.keys.contains { window[$0] == nil }
  }

  /// Each publication reads its row in a task of its own, so one can arrive after a newer version of the
  /// row is known: a send already has its server ID, which never goes away again, or a later edit is in.
  static func isStale(_ published: FullMessage, comparedTo known: FullMessage) -> Bool {
    if known.message.messageId > 0, published.message.messageId <= 0 { return true }
    // Revision 0 is a server that didn't say.
    return published.message.rev > 0 && published.message.rev < known.message.rev
  }
}
