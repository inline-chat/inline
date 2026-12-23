/// A chat's read cursor, unread count and unread mark on this device, with every rule that changes them.
///
/// **The count describes the chat as far as this device has applied it**: the messages applied here,
/// after the read cursor, that count toward unread. The rules follow from that:
/// - A message counts itself once, when its update is first applied, live or in catch-up.
/// - A count from the server replaces this one only when the server took it at the same point of the chat.
/// - When the unread messages stored here add up to the count, none is missing, so a change can be
///   counted from the stored rows. When they don't, `needsServerCount` asks for the server's count.
///
/// No database, clock or network here. `DialogReadState.swift` gathers the facts and stores the result.
struct UnreadState: Equatable, Sendable {
  /// The read cursor on this device.
  private(set) var readThrough: Int64
  /// How far the server is known to have this account's reads.
  private(set) var serverReadThrough: Int64
  private(set) var count: Int
  /// The chat was marked unread by hand.
  private(set) var isMarked: Bool
  /// What is stored here could not settle the last change: ask the server for the count.
  private(set) var needsServerCount = false

  init(readThrough: Int64 = 0, serverReadThrough: Int64 = 0, count: Int = 0, isMarked: Bool = false) {
    self.readThrough = max(0, readThrough)
    self.serverReadThrough = max(0, serverReadThrough)
    self.count = max(0, count)
    self.isMarked = isMarked
  }

  // MARK: - Messages

  /// A message that counts toward unread was applied for the first time.
  mutating func messageApplied(id: Int64) {
    if id > readThrough { count += 1 }
  }

  /// Messages were removed from the chat.
  /// - Parameters:
  ///   - removed: how many unread messages stored here are among them.
  ///   - stored: how many unread messages were stored here before.
  ///   - othersMayBeGone: whether they can include unread messages that are not stored here.
  mutating func messagesRemoved(_ removed: Int, ofStored stored: Int, othersMayBeGone: Bool) {
    if othersMayBeGone, stored != count { needsServerCount = true }
    count = max(0, count - removed)
  }

  /// Every message in the chat was removed.
  mutating func everythingRemoved() {
    count = 0
  }

  // MARK: - Reading on this device

  /// Reads through `id`, which is `stored` unread messages further. Reading through the chat's last
  /// message reads everything. Returns false when it was read already.
  mutating func readHere(through id: Int64, passing stored: Int, lastMessageID: Int64?) -> Bool {
    guard id > readThrough else { return false }
    count = Self.reaches(id, lastMessageID) ? 0 : max(0, count - stored)
    readThrough = id
    // Reading clears a mark, as the server's read does.
    isMarked = false
    return true
  }

  /// Reads the whole chat, also when its last message is not known here.
  mutating func readToEndHere(lastMessageID: Int64?) -> LocalReadChange {
    let hadUnread = count != 0 || isMarked
    count = 0
    isMarked = false
    if let lastMessageID, lastMessageID > readThrough {
      readThrough = lastMessageID
      return .advanced(throughId: lastMessageID)
    }
    // Without a cursor to push, the server still needs its own read to the end: otherwise it keeps
    // the chat unread and the next sync brings the count back.
    return hadUnread ? .clearedMark : .unchanged
  }

  /// The server has this account's reads through `id`.
  mutating func serverHasRead(through id: Int64) {
    serverReadThrough = max(serverReadThrough, id)
  }

  // MARK: - What the server says

  /// The unread messages stored here before and after a read, when this device has applied some of the
  /// chat. A chat it has applied nothing of has no local count to keep.
  struct StoredUnread: Equatable, Sendable {
    var before: Int
    var after: Int
  }

  /// Another device read through `id`. `serverCount` is what was left at that moment, so it can include
  /// messages still on their way here, which count themselves when they arrive.
  ///
  /// Returns false when this device has read that far already. Its count then belongs to an older read.
  mutating func readElsewhere(
    through id: Int64, serverCount: Int, stored: StoredUnread?, lastMessageID: Int64?
  ) -> Bool {
    serverHasRead(through: id)
    guard id > readThrough else { return false }
    readThrough = id
    isMarked = false
    if let stored, stored.before == count {
      count = stored.after
    } else if stored != nil, Self.reaches(id, lastMessageID) {
      count = 0
    } else {
      count = max(0, serverCount)
      needsServerCount = stored != nil
    }
    return true
  }

  /// The server's count at exactly the point of the chat this device has applied. It belongs to a read
  /// cursor, so it applies only at the same one. Returns whether it did.
  mutating func serverCounted(_ serverCount: Int, readThrough id: Int64) -> Bool {
    guard serverCount >= 0, max(0, id) == readThrough else { return false }
    serverHasRead(through: id)
    count = serverCount
    needsServerCount = false
    return true
  }

  /// The mark as a server dialog no older than this read cursor has it.
  mutating func serverMarked(_ marked: Bool) {
    isMarked = marked
  }

  private static func reaches(_ id: Int64, _ lastMessageID: Int64?) -> Bool {
    guard let lastMessageID else { return false }
    return id >= lastMessageID
  }
}
