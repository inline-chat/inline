import GRDB
import InlineProtocol
import RealtimeV2

/// How the updates of one apply transaction reach the unread counts, and which counts are left for the
/// server to settle.
///
/// A transaction that advances a chat's cursor applies each of its messages for the first time. So each
/// message counts itself, live or in catch-up, whether or not a history page stored its row before. A
/// count that came with the page then replaces the result if it was taken at the cursor the page ends on.
struct UnreadPage {
  enum Counting {
    /// Every message is new to the count.
    case everyMessage
    /// Outside a chat's cursor a message can arrive twice, so only a newly stored row counts.
    case insertedMessages
    /// The count does not come from these messages.
    case none
  }

  private enum Start {
    /// The stored count is at the cursor the page starts from.
    case counted
    /// This device had applied nothing of the chat: every message it holds comes from its updates.
    case nothingApplied
    /// The chat has a cursor but had no dialog, so no count either.
    case noCount
  }

  private let source: UpdateApplySource
  private let chat: (peer: Peer, start: Start)?
  private var unsettled = Set<Peer>()

  /// Create it before the transaction changes anything.
  init(_ db: Database, source: UpdateApplySource, bucketCommit: UpdateBucketCommit?) throws {
    self.source = source
    guard case let .chat(protoPeer)? = bucketCommit?.key else {
      chat = nil
      return
    }
    let peer = protoPeer.toPeer()
    let start: Start = if try Dialog.appliedSequence(db, peerId: peer) == nil {
      .nothingApplied
    } else if try Dialog.exists(db, key: Dialog.getDialogId(peerId: peer)) {
      .counted
    } else {
      .noCount
    }
    chat = (peer, start)
  }

  func counting(messagesIn peer: Peer) -> Counting {
    if let chat, chat.peer == peer { return chat.start == .counted ? .everyMessage : .none }
    return source == .realtime ? .insertedMessages : .none
  }

  /// The change to this chat could not be counted from what is stored here.
  mutating func needsServerCount(_ peer: Peer) {
    unsettled.insert(peer)
  }

  /// Settles the page's own chat. `counted` are the chats whose count the page itself carried.
  /// Returns the chats to ask the server about.
  mutating func finish(_ db: Database, counted: Set<Peer>) throws -> Set<Peer> {
    unsettled.subtract(counted)
    if let chat, !counted.contains(chat.peer) {
      switch chat.start {
        case .counted:
          break
        case .nothingApplied:
          // The server counted messages these updates didn't bring. Later updates may not either.
          if try Dialog.recountStoredUnread(db, peerId: chat.peer) { unsettled.insert(chat.peer) }
        case .noCount:
          if try Dialog.exists(db, key: Dialog.getDialogId(peerId: chat.peer)) { unsettled.insert(chat.peer) }
      }
    }
    return unsettled
  }
}
