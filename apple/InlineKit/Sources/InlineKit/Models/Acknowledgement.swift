import Foundation
import GRDB
import InlineProtocol

public enum AcknowledgementPersistenceError: Error, Equatable, Sendable {
  case missingChat(Int64)
}

/// One confirmed ACK per chat, message and actor. The existing maxId column
/// holds the exact message ID, including on migrated rows.
public struct Acknowledgement: Codable, FetchableRecord, PersistableRecord, Hashable, Sendable {
  public var chatId: Int64
  public var userId: Int64
  public var maxId: Int64
  public var revision: Int64
  public var cleared: Bool

  public static let databaseTableName = "acknowledgement"
  public static let user = belongsTo(User.self, using: ForeignKey(["userId"], to: ["id"]))

  public enum Columns {
    public static let chatId = Column("chatId")
    public static let userId = Column("userId")
    public static let maxId = Column("maxId")
    public static let revision = Column("revision")
    public static let cleared = Column("cleared")
  }

  public init(
    chatId: Int64,
    userId: Int64,
    maxId: Int64,
    revision: Int64 = 0,
    cleared: Bool = false
  ) {
    self.chatId = chatId
    self.userId = userId
    self.maxId = maxId
    self.revision = revision
    self.cleared = cleared
  }

  /// Negative revisions are reserved for in-memory row projections and are
  /// rejected by every persistence path.
  public var isOptimisticProjection: Bool { revision < 0 }

  /// Every envelope is one message's ACK state. One without an exact entry,
  /// stored before per-message ACKs, names its message in max_id.
  private static func apply(
    _ db: Database,
    cursor: InlineProtocol.ChatAcknowledgement
  ) throws -> [Acknowledgement] {
    guard cursor.chatID > 0, cursor.userID > 0 else { return [] }
    let exact = cursor.hasMessageAck
    guard !exact || cursor.messageAck.userID == cursor.userID else { return [] }
    let next = Acknowledgement(
      chatId: cursor.chatID,
      userId: cursor.userID,
      maxId: exact ? cursor.messageAck.messageID : cursor.maxID,
      revision: exact ? cursor.messageAck.revision : cursor.revision,
      cleared: exact ? cursor.messageAck.cleared : cursor.cleared
    )
    guard next.maxId > 0, next.revision >= 0 else { return [] }
    guard try Chat.exists(db, id: cursor.chatID) else {
      throw AcknowledgementPersistenceError.missingChat(cursor.chatID)
    }
    guard try next.upsertConfirmed(db) else { return [] }
    if cursor.hasUser, cursor.user.id == cursor.userID {
      _ = try User.save(db, user: cursor.user)
    }
    return [next]
  }

  /// Only a newer revision changes a stored state. The server keeps undone
  /// states with their revision, so an older replay never revives one.
  private func upsertConfirmed(_ db: Database) throws -> Bool {
    let statement = try db.cachedStatement(sql: """
      INSERT INTO acknowledgement (chatId, maxId, userId, revision, cleared)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (chatId, maxId, userId) DO UPDATE SET
        revision = excluded.revision, cleared = excluded.cleared
      WHERE excluded.revision > acknowledgement.revision
      """)
    try statement.execute(arguments: [chatId, maxId, userId, revision, cleared])
    return db.changesCount > 0
  }

  /// A history page lists every ACK state of its messages as of its sequence.
  /// The enclosing history admission has validated the chat and sequence.
  @discardableResult
  static func savePage(
    _ db: Database,
    page: InlineProtocol.MessageAcks,
    chatId: Int64,
    messageIds: Set<Int64>,
    seq: Int64
  ) throws -> Bool {
    var actorsByMessage: [Int64: Set<Int64>] = [:]
    for entry in page.acks {
      guard messageIds.contains(entry.messageID), entry.userID > 0,
            entry.revision >= 0, entry.revision <= seq,
            actorsByMessage[entry.messageID, default: []].insert(entry.userID).inserted
      else { throw HistoryPageAdmissionError.malformedPage }
    }
    guard !messageIds.isEmpty else { return false }
    // A state newer than the page arrived as an update and stays.
    let local = try Acknowledgement
      .filter(Columns.chatId == chatId && messageIds.contains(Columns.maxId) && Columns.revision <= seq)
      .fetchAll(db)
    var changed = false
    for row in local where actorsByMessage[row.maxId]?.contains(row.userId) != true {
      try row.delete(db)
      changed = true
    }
    var activeActors: Set<Int64> = []
    for entry in page.acks {
      if !entry.cleared { activeActors.insert(entry.userID) }
      let row = Acknowledgement(
        chatId: chatId, userId: entry.userID, maxId: entry.messageID,
        revision: entry.revision, cleared: entry.cleared
      )
      if try row.upsertConfirmed(db) { changed = true }
    }
    for user in page.users where activeActors.remove(user.id) != nil {
      _ = try User.save(db, user: user)
    }
    return changed
  }

  @discardableResult
  public static func save(_ db: Database, cursor: InlineProtocol.ChatAcknowledgement) throws -> [Int64] {
    try apply(db, cursor: cursor).map(\.maxId).sorted()
  }

  /// Chat-level snapshots carry one state per actor. Omission here is never
  /// a clear. Message pages use savePage instead.
  @discardableResult
  public static func save(
    _ db: Database,
    cursors: [InlineProtocol.ChatAcknowledgement],
    chatId: Int64,
    publishChanges: Bool = false,
    animated: Bool = false,
    publisher: MessagesPublisher? = nil
  ) throws -> [Int64] {
    var accepted: [Acknowledgement] = []
    for cursor in cursors where cursor.chatID == chatId {
      accepted += try apply(db, cursor: cursor)
    }
    let affectedIDs = Set(accepted.map(\.maxId)).sorted()
    guard publishChanges, !accepted.isEmpty,
          let chat = try Chat.fetchOne(db, id: chatId) else { return affectedIDs }
    let actorIds = Set(accepted.map(\.userId))
    let users = try User.userInfoQuery().filter(actorIds.contains(Column("id"))).fetchAll(db)
    let usersByID = Dictionary(uniqueKeysWithValues: users.map { ($0.user.id, $0) })
    let changes = accepted.map { FullAcknowledgement(acknowledgement: $0, userInfo: usersByID[$0.userId]) }
    // Publish the committed cursor projection; publication never fetches message rows.
    db.afterNextTransaction { _ in
      Task { @MainActor in
        (publisher ?? .shared).acknowledgementsChanged(changes, peer: chat.peerId.toPeer(), animated: animated)
      }
    }
    return affectedIDs
  }
}

public struct FullAcknowledgement: Codable, FetchableRecord, Hashable, Sendable {
  public var acknowledgement: Acknowledgement
  public var userInfo: UserInfo?

  public init(acknowledgement: Acknowledgement, userInfo: UserInfo? = nil) {
    self.acknowledgement = acknowledgement
    self.userInfo = userInfo
  }
}

/// A resident-row projection. Optimistic state is never written to GRDB; a
/// conditional restore prevents an older failure from replacing confirmed state.
public enum AcknowledgementProjection: Equatable, Sendable {
  case replace(FullAcknowledgement)
  case restore(
    chatId: Int64,
    messageId: Int64,
    userId: Int64,
    replacingRevision: Int64,
    previous: FullAcknowledgement?
  )

  var messageId: Int64 {
    switch self {
      case let .replace(row): row.acknowledgement.maxId
      case let .restore(_, messageId, _, _, _): messageId
    }
  }
}

public struct AcknowledgementAction: Equatable, Sendable {
  public var clear: Bool
  public var expectedRevision: Int64

  public init(clear: Bool, expectedRevision: Int64) {
    self.clear = clear
    self.expectedRevision = expectedRevision
  }
}

public extension FullMessage {
  /// Presentation includes active rows only; tombstones stay available for same-target reactivation.
  var acknowledgementActors: [FullAcknowledgement] {
    (acknowledgements ?? []).filter { !$0.acknowledgement.cleared }
  }

  func acknowledgementState(for userId: Int64?) -> Acknowledgement? {
    guard let userId, userId > 0 else { return nil }
    if let own = currentUserAcknowledgement, own.userId == userId,
       own.chatId == chatId, own.maxId == message.messageId { return own }
    return acknowledgements?.first {
      $0.acknowledgement.userId == userId && $0.acknowledgement.maxId == message.messageId
        && $0.acknowledgement.chatId == chatId
    }?.acknowledgement
  }

  func acknowledgementAction(currentUserId: Int64?) -> AcknowledgementAction? {
    guard let currentUserId, currentUserId > 0,
          message.messageId > 0,
          message.status != .sending,
          message.status != .failed,
          !message.isServiceMessage else { return nil }
    let state = acknowledgementState(for: currentUserId)
    return AcknowledgementAction(
      clear: state?.cleared == false,
      expectedRevision: state?.revision ?? 0
    )
  }

  /// Apply an already-committed cursor to a loaded row without fetching it again.
  mutating func applyAcknowledgement(_ cursor: FullAcknowledgement, currentUserId: Int64?) {
    applyAcknowledgement(.replace(cursor), currentUserId: currentUserId)
  }

  mutating func applyAcknowledgement(_ projection: AcknowledgementProjection, currentUserId: Int64?) {
    guard projection.messageId == message.messageId else { return }
    switch projection {
      case let .replace(cursor):
        let next = cursor.acknowledgement
        guard next.chatId == chatId else { return }
        if let current = acknowledgementState(for: next.userId),
           !current.isOptimisticProjection, !next.isOptimisticProjection,
           next.revision < current.revision { return }
        replaceAcknowledgement(cursor, userId: next.userId, currentUserId: currentUserId)

      case let .restore(chatId, _, userId, replacingRevision, previous):
        guard chatId == self.chatId, userId == currentUserId, replacingRevision < 0,
              currentUserAcknowledgement?.revision == replacingRevision else { return }
        replaceAcknowledgement(previous, userId: userId, currentUserId: currentUserId)
    }
  }

  private mutating func replaceAcknowledgement(
    _ cursor: FullAcknowledgement?,
    userId: Int64,
    currentUserId: Int64?
  ) {
    acknowledgements?.removeAll { $0.acknowledgement.userId == userId }
    if var cursor, cursor.acknowledgement.maxId == message.messageId {
      // A self-Ack can show the sender's face immediately, before the optimistic profile read returns.
      if cursor.userInfo == nil, !cursor.acknowledgement.cleared, senderInfo?.user.id == userId {
        cursor.userInfo = senderInfo
      }
      if acknowledgements == nil { acknowledgements = [] }
      acknowledgements?.append(cursor)
      acknowledgements?.sort { $0.acknowledgement.userId < $1.acknowledgement.userId }
    }
    if userId == currentUserId { currentUserAcknowledgement = cursor?.acknowledgement }
  }

  var withoutAcknowledgements: FullMessage {
    var message = self
    message.acknowledgements = nil
    message.currentUserAcknowledgement = nil
    return message
  }

  var acknowledgementPillWidth: CGFloat {
    AcknowledgementLayout.pillWidth(actorCount: acknowledgementActors.count)
  }

  var acknowledgementMinimumPillWidth: CGFloat {
    acknowledgementPillWidth
  }

  var acknowledgementLabel: String {
    let actors = acknowledgementActors
    let confirmedActors = actors.filter { !$0.acknowledgement.isOptimisticProjection }
    let hasPendingActor = confirmedActors.count != actors.count
    guard !confirmedActors.isEmpty else {
      return hasPendingActor ? String(localized: "Sending your Ack") : String(localized: "Ack")
    }
    let names = confirmedActors.compactMap { $0.userInfo?.user.shortDisplayName }
    let confirmedLabel: String
    if confirmedActors.count == 1, let name = names.first {
      confirmedLabel = String(localized: "Ack by \(name)")
    } else {
      let shown = Array(names.prefix(3))
      let hiddenCount = confirmedActors.count - shown.count
      if shown.isEmpty {
        confirmedLabel = String(localized: "Ack by \(confirmedActors.count) people")
      } else if hiddenCount > 0 {
        let more = String(localized: "\(hiddenCount) more", comment: "Last item of a list of names, as in Ava, Sam, and 2 more")
        confirmedLabel = String(localized: "Ack by \((shown + [more]).formatted(.list(type: .and)))")
      } else {
        confirmedLabel = String(localized: "Ack by \(shown.formatted(.list(type: .and)))")
      }
    }
    if hasPendingActor {
      return String(localized: "\(confirmedLabel). Your Ack is syncing")
    }
    return confirmedLabel
  }

  /// Compact, non-interactive context-menu attribution for the active cursor actors.
  var acknowledgementAttributionLabel: String? {
    let actors = acknowledgementActors
    guard !actors.isEmpty else { return nil }

    let names = actors.compactMap { $0.userInfo?.user.shortDisplayName }
    let shown = Array(names.prefix(3))
    let hiddenCount = actors.count - shown.count
    guard !shown.isEmpty else {
      return actors.count == 1
        ? String(localized: "Ack by 1 person")
        : String(localized: "Ack by \(actors.count) people")
    }

    if hiddenCount > 0 {
      let more = String(localized: "\(hiddenCount) more", comment: "Last item of a list of names, as in Ava, Sam, and 2 more")
      return String(localized: "Ack by \((shown + [more]).formatted(.list(type: .and)))")
    }

    // "Ava", "Ava and Sam", "Ava, Sam, and Lee" in English; each language joins lists its own way.
    return String(localized: "Ack by \(shown.formatted(.list(type: .and)))")
  }
}

public enum AcknowledgementLayout {
  public static let avatarSize: CGFloat = 12
  public static let avatarStride: CGFloat = 9
  public static let avatarStartX: CGFloat = 14

  /// Both native leaves cap the count font at 11pt. Eight points per monospaced
  /// digit (including the plus) leaves room without changing message wrapping.
  public static func countWidth(_ count: Int, includesPlus: Bool = false) -> CGFloat {
    CGFloat(String(max(0, count)).count + (includesPlus ? 1 : 0)) * 8
  }

  public static func pillWidth(actorCount: Int) -> CGFloat {
    guard actorCount > 0 else { return 0 }
    if actorCount <= 3 {
      return 28 + CGFloat(actorCount - 1) * avatarStride
    }
    return max(28, 16 + countWidth(actorCount))
  }

  public static func avatarOriginX(at index: Int) -> CGFloat {
    avatarStartX + CGFloat(max(0, index)) * avatarStride
  }

  public static func countOriginX(visibleAvatarCount: Int) -> CGFloat {
    guard visibleAvatarCount > 0 else { return avatarStartX }
    return avatarStartX
      + avatarSize
      + CGFloat(visibleAvatarCount - 1) * avatarStride
      + 2
  }

  public static func visibleAvatarCount(actorCount: Int, width: CGFloat, availableAvatarCount: Int = .max) -> Int {
    guard actorCount <= 3 else { return 0 }
    let maximum = max(0, min(3, actorCount, availableAvatarCount))
    for shown in stride(from: maximum, through: 0, by: -1) {
      let remaining = actorCount - shown
      let required = remaining == 0
        ? pillWidth(actorCount: shown)
        : countOriginX(visibleAvatarCount: shown)
          + countWidth(remaining, includesPlus: shown > 0)
          + 2
      if width >= required { return shown }
    }
    return 0
  }

  /// First strong letter determines the message edge; neutral content uses the native layout direction.
  public static func isRTL(_ text: String?, fallback: Bool = false) -> Bool {
    for scalar in (text ?? "").unicodeScalars {
      if scalar.value == 0x200F { return true }
      if scalar.value == 0x200E { return false }
      guard CharacterSet.letters.contains(scalar) else { continue }
      switch scalar.value {
      case 0x0590 ... 0x08FF, 0xFB1D ... 0xFDFF, 0xFE70 ... 0xFEFF,
           0x10800 ... 0x10FFF, 0x1E800 ... 0x1E95F:
        return true
      default:
        return false
      }
    }
    return fallback
  }
}
