import Auth
import Foundation
import GRDB

public struct CommandBarCatalogSnapshot: Sendable {
  public let chats: [HomeChatListItemSnapshot]
  public let knownUsers: [User]
  public let spaces: [Space]

  public init(chats: [HomeChatListItemSnapshot], knownUsers: [User] = [], spaces: [Space]) {
    self.chats = chats
    self.knownUsers = knownUsers
    self.spaces = spaces
  }
}

public extension AppDatabase {
  /// Fetches every local destination needed by CMD+K in one consistent database read.
  ///
  /// Bots follow who can reach them: one the viewer isn't known to reach is
  /// not offered as a person to message, and a chat with a bot the server
  /// said they can't reach is left out.
  func fetchCommandBarCatalogSnapshot(viewerUserId: Int64? = Auth.shared.getCurrentUserId()) async throws
    -> CommandBarCatalogSnapshot
  {
    try await reader.read { db in
      let bots = try BotVisibility.fetch(db, viewerUserId: viewerUserId)
      return CommandBarCatalogSnapshot(
        chats: try ChatDestinationCatalogSnapshotQuery.fetchAll(db).filter { snapshot in
          guard case let .user(id) = snapshot.peerId else { return true }
          return !bots.unreachable.contains(id)
        },
        knownUsers: try ChatDestinationUserQuery.fetchAll(db).filter { !bots.notOffered.contains($0.id) },
        spaces: try Space.catalogActive().fetchAll(db)
      )
    }
  }

  /// Fetches the compact destination graph needed by CMD+K without hydrating message media,
  /// translations, documents, sender profiles, or other rich chat-list presentation state.
  func fetchCommandBarChatCatalogSnapshots() async throws -> [HomeChatListItemSnapshot] {
    try await reader.read { db in
      try ChatDestinationCatalogSnapshotQuery.fetchAll(db)
    }
  }
}

enum ChatDestinationCatalogSnapshotQuery {
  /// Every table `fetchAll` reads, whole. Declared so an observation fetches on a reader after each commit;
  /// `tracking { }` would refetch the whole catalog on the writer, inside every commit (about 1 s per write on a
  /// 1,280-chat phone). `Document` titles an untitled reply thread whose anchor message is a document.
  /// `ObservedRegionTests` checks it covers what the fetch reads.
  /// Users only through the columns `ChatDestinationUserQuery` reads, so presence (`online`, `lastOnline`, written
  /// for one user at a time on every presence update) doesn't wake the catalog.
  static let observedRegion: [any DatabaseRegionConvertible] = wholeTables(
    Dialog.self, DialogCatalogExclusion.self, Chat.self, Space.self, Message.self, Document.self
  ) + [ChatDestinationUserQuery.request()]

  static func fetchAll(_ db: Database) throws -> [HomeChatListItemSnapshot] {
    let dialogs = try Dialog
      .applyingChatListVisibilityFilter(Dialog.all())
      .fetchAll(db)
    guard dialogs.isEmpty == false else { return [] }

    let chatIDs = Set(dialogs.compactMap { $0.chatId ?? $0.peerThreadId })
    let chats = try fetch(Chat.self, ids: chatIDs, db: db)
    let chatsByID = Dictionary(uniqueKeysWithValues: chats.map { ($0.id, $0) })

    let userIDs = Set(dialogs.compactMap(\.peerUserId))
    let users = try ChatDestinationUserQuery.fetch(ids: userIDs, db: db)
    let usersByID = Dictionary(uniqueKeysWithValues: users.map { ($0.id, UserInfo(user: $0)) })

    let spaceIDs = Set(dialogs.compactMap { dialog in
      let chatID = dialog.chatId ?? dialog.peerThreadId
      return dialog.spaceId ?? chatID.flatMap { chatsByID[$0]?.spaceId }
    })
    let spaces = try fetch(Space.self, ids: spaceIDs, db: db)
    let spacesByID = Dictionary(uniqueKeysWithValues: spaces.map { ($0.id, $0) })
    let lastMessageDates = try lastMessageDatesByChatID(chats: chats, db: db)

    let items = dialogs.compactMap { dialog -> HomeChatItem? in
      guard let chatID = dialog.chatId ?? dialog.peerThreadId,
            let chat = chatsByID[chatID]
      else { return nil }

      let user = dialog.peerUserId.flatMap { usersByID[$0] }
      let spaceID = dialog.spaceId ?? chat.spaceId
      return HomeChatItem(
        dialog: dialog,
        user: user,
        chat: chat,
        lastMessage: nil,
        space: spaceID.flatMap { spacesByID[$0] }
      )
    }

    let titles = try ReplyThreadTitleFallback.titlesByChatId(for: items, db: db)
    let parentTitles = try ReplyThreadTitleFallback.parentTitlesByChatId(for: items, db: db)
    let snapshots = items.map { item in
      HomeChatListItemSnapshot(
        item: item,
        titleOverride: item.chat.flatMap { titles[$0.id] },
        parentTitle: item.chat.flatMap { parentTitles[$0.id] },
        previewOverride: "",
        sortDateOverride: item.chat.flatMap { lastMessageDates[$0.id] ?? $0.date }
      )
    }
    .sorted(by: snapshotPrecedes)

    return snapshots.filter { $0.archived == false } + snapshots.filter(\.archived)
  }

  private static func fetch<Record: FetchableRecord & TableRecord & Identifiable>(
    _ type: Record.Type,
    ids: Set<Int64>,
    db: Database
  ) throws -> [Record] where Record.ID == Int64 {
    guard ids.isEmpty == false else { return [] }
    return try type
      .filter(ids.contains(Column("id")))
      .fetchAll(db)
  }

  private static func lastMessageDatesByChatID(
    chats: [Chat],
    db: Database
  ) throws -> [Int64: Date] {
    let chatIDs = chats.compactMap { $0.lastMsgId == nil ? nil : $0.id }
    guard chatIDs.isEmpty == false else { return [:] }

    var result: [Int64: Date] = [:]
    result.reserveCapacity(chatIDs.count)
    for offset in stride(from: 0, to: chatIDs.count, by: 500) {
      let chunk = Array(chatIDs[offset ..< min(offset + 500, chatIDs.count)])
      let rows = try Row.fetchAll(db, sql: lastMessageDateSQL(count: chunk.count), arguments: StatementArguments(chunk))
      for row in rows {
        let chatID: Int64 = row["chatID"]
        guard let date: Date = row["messageDate"] else { continue }
        result[chatID] = date
      }
    }
    return result
  }

  /// Each chat's last message date, by a lookup per chat on `message`'s (messageId, chatId) key. A join lets
  /// SQLite pick the order, and planner statistics taken while `message` was small make it scan every message
  /// and probe `chat` per row (770–840 ms on a 1,280-chat phone instead of 1 ms).
  static func lastMessageDateSQL(count: Int) -> String {
    let placeholders = Array(repeating: "?", count: count).joined(separator: ", ")
    return """
    SELECT "chat"."id" AS "chatID",
      (SELECT "message"."date" FROM "message"
       WHERE "message"."messageId" = "chat"."lastMsgId" AND "message"."chatId" = "chat"."id") AS "messageDate"
    FROM "chat"
    WHERE "chat"."id" IN (\(placeholders))
    """
  }

  private static func snapshotPrecedes(
    _ lhs: HomeChatListItemSnapshot,
    _ rhs: HomeChatListItemSnapshot
  ) -> Bool {
    if lhs.pinned != rhs.pinned { return lhs.pinned }
    if lhs.pinned, rhs.pinned, lhs.id != rhs.id { return lhs.id > rhs.id }
    if lhs.sortDate != rhs.sortDate { return lhs.sortDate > rhs.sortDate }
    return lhs.id > rhs.id
  }
}

enum ChatDestinationUserQuery {
  static func fetchAll(_ db: Database) throws -> [User] {
    try request().fetchAll(db)
  }

  static func fetch(ids: Set<Int64>, db: Database) throws -> [User] {
    guard ids.isEmpty == false else { return [] }
    return try request()
      .filter(ids.contains(User.Columns.id))
      .fetchAll(db)
  }

  static func request() -> QueryInterfaceRequest<User> {
    // Presence is not presentation state for destination catalogs. Excluding it also keeps
    // historical invalid cache values from poisoning Forward and Command-K projections.
    User
      .select(
        User.Columns.id,
        User.Columns.email,
        User.Columns.firstName,
        User.Columns.lastName,
        User.Columns.bio,
        User.Columns.date,
        User.Columns.username,
        User.Columns.phoneNumber,
        User.Columns.pendingSetup,
        User.Columns.timeZone,
        User.Columns.profileFileId,
        User.Columns.profileCdnUrl,
        User.Columns.profileLocalPath,
        User.Columns.profileFileUniqueId,
        User.Columns.bot
      )
  }
}
