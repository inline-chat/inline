import Foundation
import GRDB
import InlineProtocol
import RealtimeV2

/// What reading changed on this device.
enum LocalReadChange: Equatable {
  /// Nothing to read.
  case unchanged
  /// The read cursor moved: `ReadStateSync` pushes it.
  case advanced(throughId: Int64)
  /// The mark or count was cleared without moving the cursor (it was already at the end, or the
  /// chat's last message isn't stored here): the server needs its own read to the end.
  case clearedMark
}

/// Where the server took an unread count, compared with what this device has applied of the chat.
enum UnreadCountPoint {
  /// The same point: the count covers exactly the messages applied here.
  case same
  /// Another point, or an unknown one: messages on their way here may be in it already.
  case other
  /// This device has applied nothing of the chat, so it has no count of its own.
  case nothingAppliedHere
}

// The rules for a chat's unread state are in `UnreadState`. This file gathers the facts they need from
// the database and stores the result.
//
// Reading follows Telegram's model: the read cursor and unread count move in the local database
// the moment messages are seen, so the chat, chat list, app icon and Dock change together, and
// `ReadStateSync` pushes the cursor afterwards (`applyMaxReadIndexInteractively` and
// `ManagedSynchronizePeerReadStates`).
extension Dialog {
  var unread: UnreadState {
    UnreadState(
      readThrough: readInboxMaxId ?? 0,
      serverReadThrough: serverReadInboxMaxId ?? 0,
      count: unreadCount ?? 0,
      isMarked: unreadMark == true
    )
  }

  /// Stores `state`, leaving the columns it did not change as they were: a chat that was never read
  /// keeps no cursor.
  mutating func setUnread(_ state: UnreadState) {
    let current = unread
    if state.readThrough != current.readThrough { readInboxMaxId = state.readThrough }
    if state.serverReadThrough != current.serverReadThrough { serverReadInboxMaxId = state.serverReadThrough }
    if state.count != current.count || unreadCount == nil { unreadCount = state.count }
    if state.isMarked != current.isMarked { unreadMark = state.isMarked }
  }

  // MARK: - Reading on this device

  /// Reads through `maxId` on this device. The count drops by the stored messages in the range
  /// that count toward unread, as the server counts them; reading through the chat's last
  /// message reads everything. Callers cap `maxId` to certified history (`AutomaticReadAdmission`),
  /// so no message in the range is missing from the count.
  static func applyLocalRead(_ db: Database, peerId: Peer, through maxId: Int64) throws -> LocalReadChange {
    guard maxId > 0, var dialog = try Dialog.get(peerId: peerId).fetchOne(db) else { return .unchanged }
    var unread = dialog.unread
    guard maxId > unread.readThrough else { return .unchanged }
    let passed = try dialog.chatId.map {
      try Message.localUnreadCount(db, chatId: $0, after: unread.readThrough, through: maxId)
    }
    guard try unread.readHere(
      through: maxId, passing: passed ?? 0, lastMessageID: lastConfirmedMessageId(db, dialog: dialog)
    ) else { return .unchanged }
    dialog.setUnread(unread)
    try dialog.update(db)
    return .advanced(throughId: maxId)
  }

  /// Reads the whole chat on this device: through its last message, count zero, no mark.
  static func applyLocalReadToEnd(_ db: Database, peerId: Peer) throws -> LocalReadChange {
    guard var dialog = try Dialog.get(peerId: peerId).fetchOne(db) else { return .unchanged }
    var unread = dialog.unread
    let change = try unread.readToEndHere(lastMessageID: lastConfirmedMessageId(db, dialog: dialog))
    guard change != .unchanged else { return .unchanged }
    dialog.setUnread(unread)
    try dialog.update(db)
    return change
  }

  /// The cursor to push for this dialog, or nil when the server has it.
  static func pendingReadMaxId(_ db: Database, dialogId: Int64) throws -> Int64? {
    guard let unread = try Dialog.fetchOne(db, id: dialogId)?.unread else { return nil }
    return unread.readThrough > unread.serverReadThrough ? unread.readThrough : nil
  }

  /// Records that the server has this dialog's reads through `maxId`.
  static func confirmServerRead(_ db: Database, dialogId: Int64, through maxId: Int64) throws {
    guard var dialog = try Dialog.fetchOne(db, id: dialogId) else { return }
    var unread = dialog.unread
    unread.serverHasRead(through: maxId)
    guard unread != dialog.unread else { return }
    dialog.setUnread(unread)
    try dialog.update(db)
  }

  /// Dialogs with reads the server has not got, for the sync to resume after a relaunch or a
  /// reconnect.
  static func pendingReadPeers(_ db: Database) throws -> [Peer] {
    try Dialog
      .filter(sql: #"COALESCE("readInboxMaxId", 0) > COALESCE("serverReadInboxMaxId", 0)"#)
      .fetchAll(db)
      .map(\.peerId)
  }

  // MARK: - Messages applied and removed

  /// Counts a message whose update was applied for the first time. Runs for every incoming message:
  /// cached statements over the two counters, no record decode.
  static func countAppliedMessage(_ db: Database, peerId: Peer, messageId: Int64) throws -> AppliedMessageCount {
    let id = getDialogId(peerId: peerId)
    guard let row = try Row.fetchOne(
      db.cachedStatement(sql: "SELECT unreadCount, readInboxMaxId FROM dialog WHERE id = ?"), arguments: [id]
    ) else { return .noDialog }
    // `decode` throws on a value that doesn't convert, as fetching a `Dialog` does.
    var unread = try UnreadState(
      readThrough: row.decode(Int64?.self, forColumn: "readInboxMaxId") ?? 0,
      count: row.decode(Int?.self, forColumn: "unreadCount") ?? 0
    )
    let before = unread.count
    unread.messageApplied(id: messageId)
    guard unread.count != before else { return .alreadyRead }
    try db.cachedStatement(sql: "UPDATE dialog SET unreadCount = ? WHERE id = ?")
      .execute(arguments: [unread.count, id])
    return .counted(unread.count)
  }

  enum AppliedMessageCount: Equatable {
    case counted(Int)
    case alreadyRead
    case noDialog
  }

  /// Lowers the count for messages about to be deleted. Returns true when some of them are not stored
  /// here and may have been counted, so only the server knows the count now.
  static func uncountMessages(_ db: Database, chatId: Int64, messageIds: [Int64]) throws -> Bool {
    guard var dialog = try unreadDialog(db, chatId: chatId) else { return false }
    var unread = dialog.unread
    let afterCursor = messageIds.filter { $0 > unread.readThrough }
    guard !afterCursor.isEmpty else { return false }

    let (stored, counted) = try Message.storedUnread(db, chatId: chatId, among: afterCursor)
    let othersMayBeGone = stored < Set(afterCursor).count
    guard counted > 0 || othersMayBeGone else { return false }
    try unread.messagesRemoved(
      counted,
      ofStored: othersMayBeGone ? Message.localUnreadCount(db, chatId: chatId, after: unread.readThrough) : 0,
      othersMayBeGone: othersMayBeGone
    )
    dialog.setUnread(unread)
    try dialog.update(db)
    return unread.needsServerCount
  }

  private static func unreadDialog(_ db: Database, chatId: Int64) throws -> Dialog? {
    try Dialog.filter(Columns.chatId == chatId && Columns.unreadCount > 0).fetchOne(db)
  }

  /// Counts the unread messages stored here, for a chat this device has applied from its first message on.
  /// Returns whether that changed the count.
  static func recountStoredUnread(_ db: Database, peerId: Peer) throws -> Bool {
    guard var dialog = try Dialog.get(peerId: peerId).fetchOne(db), let chatId = dialog.chatId else { return false }
    let count = try Message.localUnreadCount(db, chatId: chatId, after: dialog.unread.readThrough)
    guard (dialog.unreadCount ?? 0) != count else { return false }
    dialog.unreadCount = count
    try dialog.update(db)
    return true
  }

  // MARK: - What the server says

  /// Another device read this chat. `advanced` is false when this device has read that far already.
  mutating func readElsewhere(
    _ db: Database, through maxId: Int64, serverCount: Int
  ) throws -> (advanced: Bool, needsServerCount: Bool) {
    var unread = unread
    let advanced = try unread.readElsewhere(
      through: maxId,
      serverCount: serverCount,
      stored: storedUnread(db, readingThrough: maxId),
      lastMessageID: Self.lastConfirmedMessageId(db, dialog: self)
    )
    setUnread(unread)
    return (advanced, unread.needsServerCount)
  }

  /// Takes the server's count for the point of the chat this device has applied. Returns whether it
  /// belongs to this device's read cursor.
  mutating func takeServerCount(of dialog: InlineProtocol.Dialog) -> Bool {
    guard dialog.hasUnreadCount, dialog.readMaxID >= 0 else { return false }
    var unread = unread
    // The server leaves `readMaxID` out for a chat that was never read, and it then reads as 0.
    guard unread.serverCounted(Int(dialog.unreadCount), readThrough: dialog.readMaxID) else { return false }
    setUnread(unread)
    return true
  }

  /// The read state of a full server dialog (`self`) merged over the stored one.
  ///
  /// The server's cursor is confirmed, but it never moves the local cursor back, and the count and mark
  /// stay with the cursor they belong to: a dialog behind this device predates a read made here. Like
  /// Telegram keeping local read state while `localReadMarkIsAheadOfServer`.
  /// - Parameter keepsCursor: leaves this device's cursor and mark alone, for a snapshot that does not
  ///   order reads: the user's own updates move them.
  /// - Returns: whether only the server can tell the count now.
  mutating func mergeReadState(
    _ db: Database, over existing: Dialog, serverCount: Int?, countPoint: UnreadCountPoint, keepsCursor: Bool = false
  ) throws -> Bool {
    let serverReadThrough = max(0, readInboxMaxId ?? 0)
    let hasServerCursor = readInboxMaxId != nil
    let serverMark = unreadMark
    var unread = existing.unread
    if hasServerCursor { unread.serverHasRead(through: serverReadThrough) }

    if serverReadThrough > unread.readThrough, !keepsCursor {
      let count = serverCount ?? 0
      _ = try unread.readElsewhere(
        through: serverReadThrough,
        serverCount: count,
        stored: countPoint == .other ? existing.storedUnread(db, readingThrough: serverReadThrough) : nil,
        lastMessageID: Self.lastConfirmedMessageId(db, dialog: existing)
      )
    } else if countPoint != .other, let serverCount {
      _ = unread.serverCounted(serverCount, readThrough: serverReadThrough)
    }

    readInboxMaxId = existing.readInboxMaxId
    serverReadInboxMaxId = existing.serverReadInboxMaxId ?? (hasServerCursor ? serverReadThrough : nil)
    unreadCount = existing.unreadCount
    unreadMark = existing.unreadMark
    setUnread(unread)
    if !keepsCursor, serverReadThrough >= max(0, existing.readInboxMaxId ?? 0) {
      unreadMark = serverMark
    }
    return unread.needsServerCount
  }

  /// Asks the server for this chat's count once the transaction is committed.
  func askForServerCount(_ db: Database) {
    let peer = peerId
    db.afterNextTransaction { _ in ReadStateSync.shared.schedule(peer, validatingCount: true) }
  }

  /// The stored unread messages before and after a read, or nil when this device has applied nothing of
  /// the chat.
  private func storedUnread(_ db: Database, readingThrough maxId: Int64) throws -> UnreadState.StoredUnread? {
    guard let chatId, try Self.appliedSequence(db, peerId: peerId) != nil else { return nil }
    return try .init(
      before: Message.localUnreadCount(db, chatId: chatId, after: unread.readThrough),
      after: Message.localUnreadCount(db, chatId: chatId, after: max(maxId, unread.readThrough))
    )
  }

  /// The chat sequence this device has applied, or nil before its first update or snapshot. Zero is a
  /// position too: a snapshot of a chat older than its journal.
  static func appliedSequence(_ db: Database, peerId: Peer) throws -> Int64? {
    let key = BucketKey.chat(peer: peerId.toHistoryProtocolPeer())
    return try Int64.fetchOne(
      db.cachedStatement(sql: "SELECT seq FROM sync_bucket_state WHERE bucketType = ? AND entityId = ?"),
      arguments: [key.getBucket(), key.getEntityId()]
    )
  }

  /// Whether the count in a fetched chat applies here: same point of the chat, same read cursor.
  static func hasServerCount(
    _ db: Database, peerId: Peer, from response: InlineProtocol.GetChatResult
  ) throws -> Bool {
    guard let dialog = try Dialog.get(peerId: peerId).fetchOne(db) else { return true }
    return try countPoint(db, peerId: peerId, sequence: Int64(response.chat.seq)) != .other
      && dialog.unread.readThrough == max(0, response.dialog.readMaxID)
  }

  /// Where a chat snapshot at `sequence` stands against what this device has applied.
  static func countPoint(_ db: Database, peerId: Peer, sequence: Int64?) throws -> UnreadCountPoint {
    guard let applied = try appliedSequence(db, peerId: peerId) else { return .nothingAppliedHere }
    return sequence == applied ? .same : .other
  }

  /// The chat's newest message the server has assigned an id to, if known here.
  private static func lastConfirmedMessageId(_ db: Database, dialog: Dialog) throws -> Int64? {
    let chat: Chat? = if let chatId = dialog.chatId {
      try Chat.fetchOne(db, id: chatId)
    } else {
      try Chat.getByPeerId(db: db, peerId: dialog.peerId)
    }
    guard let lastMsgId = chat?.lastMsgId, lastMsgId > 0 else { return nil }
    return lastMsgId
  }
}

/// The unread messages stored here before history is cleared, to lower each chat's count by the ones
/// that went with it.
struct UnreadBeforeClear {
  private let storedByDialog: [Int64: Int]

  init(_ db: Database, chatIds: [Int64]) throws {
    let dialogs = try Dialog
      .filter(chatIds.contains(Dialog.Columns.chatId) && Dialog.Columns.unreadCount > 0)
      .fetchAll(db)
    storedByDialog = try Dictionary(uniqueKeysWithValues: dialogs.compactMap { dialog in
      guard let chatId = dialog.chatId else { return nil }
      return try (dialog.id, Message.localUnreadCount(db, chatId: chatId, after: dialog.unread.readThrough))
    })
  }

  /// Returns the chats where unread messages that are not stored here may have gone too: only the server
  /// knows their count now.
  func lowerCounts(_ db: Database, clearedEverything: Bool) throws -> [Peer] {
    var unsettled: [Peer] = []
    for (id, storedBefore) in storedByDialog {
      guard var dialog = try Dialog.fetchOne(db, id: id), let chatId = dialog.chatId else { continue }
      var unread = dialog.unread
      if clearedEverything {
        unread.everythingRemoved()
      } else {
        let storedAfter = try Message.localUnreadCount(db, chatId: chatId, after: unread.readThrough)
        unread.messagesRemoved(storedBefore - storedAfter, ofStored: storedBefore, othersMayBeGone: true)
      }
      dialog.setUnread(unread)
      try dialog.update(db)
      if unread.needsServerCount { unsettled.append(dialog.peerId) }
    }
    return unsettled
  }
}
