import Foundation
import GRDB
import InlineProtocol
import Logger

private let unreadDiagnosticsLog = Log.scoped("UnreadDiagnostics")

public struct ApiDialog: Codable, Hashable, Sendable {
  public var peerId: Peer
  public var pinned: Bool?
  public var chatId: Int64?
  public var spaceId: Int64?
  public var unreadCount: Int?
  public var readInboxMaxId: Int64?
  public var readOutboxMaxId: Int64?
  public var archived: Bool?
  public var open: Bool?
  public var openedDate: Int64?
  public var order: String?
  public var pinnedOrder: String?
  public var folderId: Int64?
  public var sidebarVisible: Bool?
  public var chatListHidden: Bool?
  public var collapsedMaxId: Int64?
}

public struct Dialog: FetchableRecord, Identifiable, Codable, Hashable, PersistableRecord,
  TableRecord,
  Sendable, Equatable
{
  // Equal to peerId it contains information about. For threads bit sign will be "-" and users positive.
  public var id: Int64
  public var peerUserId: Int64?
  public var peerThreadId: Int64?
  public var spaceId: Int64?
  public var unreadCount: Int?
  /// The read cursor on this device. Reading moves it at once; `ReadStateSync` pushes it.
  public var readInboxMaxId: Int64?
  public var readOutboxMaxId: Int64?
  public var pinned: Bool?
  public var draftMessage: DraftMessage?
  public var archived: Bool?
  public var chatId: Int64?
  public var unreadMark: Bool?
  public var notificationSettings: DialogNotificationSettings?
  /// True when this dialog is a stable member of the sidebar inbox.
  public var open: Bool = false
  public var openedDate: Date?
  public var order: String?
  public var pinnedOrder: String?
  /// Personal folder membership. Folder and child dialogs share the `order` coordinate.
  public var folderId: Int64? = nil
  /// True when this dialog should not be shown as its own chat row in chat lists.
  public var chatListHidden: Bool? = nil
  /// Reply-thread automatic surfacing policy; nil means relevance-only default.
  public var followMode: DialogFollowMode? = nil
  public var translationEnabled: Bool? = nil
  public var translationLegacyImportPending: Bool? = nil
  /// Personal history-collapse boundary; messages at or below this ID stay hidden.
  public var collapsedMaxId: Int64? = nil
  /// Unseen mentions and replies addressed to the viewer: the server's count minus this
  /// device's unconfirmed reads. nil means unknown. It can briefly go below zero when this device
  /// reads a row the server had already read (a stale history flag) until the server's echo
  /// lands, so a failed request can restore it exactly; display it clamped at zero.
  public var unreadMentionsCount: Int? = nil
  /// The viewer's messages with unseen reactions, kept the same way as `unreadMentionsCount`.
  public var unreadReactionsCount: Int? = nil
  /// The read cursor the server has confirmed. While `readInboxMaxId` is ahead of it, this
  /// device has a read the server has not got yet (see `ReadStateSync`).
  public var serverReadInboxMaxId: Int64? = nil

  private enum CodingKeys: String, CodingKey {
    case id
    case peerUserId
    case peerThreadId
    case spaceId
    case unreadCount
    case readInboxMaxId
    case readOutboxMaxId
    case pinned
    case draftMessage
    case archived
    case chatId
    case unreadMark
    case notificationSettings
    case open
    case openedDate
    case order
    case pinnedOrder
    case folderId
    case chatListHidden
    case translationLegacyImportPending
    case translationEnabled
    case followMode
    case collapsedMaxId
    case unreadMentionsCount
    case unreadReactionsCount
    case serverReadInboxMaxId
  }

  public enum Columns {
    public static let id = Column(CodingKeys.id)
    public static let peerUserId = Column(CodingKeys.peerUserId)
    public static let peerThreadId = Column(CodingKeys.peerThreadId)
    public static let spaceId = Column(CodingKeys.spaceId)
    public static let unreadCount = Column(CodingKeys.unreadCount)
    public static let readInboxMaxId = Column(CodingKeys.readInboxMaxId)
    public static let readOutboxMaxId = Column(CodingKeys.readOutboxMaxId)
    public static let pinned = Column(CodingKeys.pinned)
    public static let draftMessage = Column(CodingKeys.draftMessage)
    public static let archived = Column(CodingKeys.archived)
    public static let chatId = Column(CodingKeys.chatId)
    public static let unreadMark = Column(CodingKeys.unreadMark)
    public static let notificationSettings = Column(CodingKeys.notificationSettings)
    public static let open = Column(CodingKeys.open)
    public static let openedDate = Column(CodingKeys.openedDate)
    public static let order = Column(CodingKeys.order)
    public static let pinnedOrder = Column(CodingKeys.pinnedOrder)
    public static let folderId = Column(CodingKeys.folderId)
    public static let chatListHidden = Column(CodingKeys.chatListHidden)
    public static let translationEnabled = Column(CodingKeys.translationEnabled)
    public static let followMode = Column(CodingKeys.followMode)
    public static let collapsedMaxId = Column(CodingKeys.collapsedMaxId)
    public static let unreadMentionsCount = Column(CodingKeys.unreadMentionsCount)
    public static let unreadReactionsCount = Column(CodingKeys.unreadReactionsCount)
    public static let serverReadInboxMaxId = Column(CodingKeys.serverReadInboxMaxId)
  }

  public static let space = belongsTo(Space.self)
  public var space: QueryInterfaceRequest<Space> {
    request(for: Dialog.space)
  }

  static let peerUserChat = hasOne(
    Chat.self,
    through: peerUser,
    using: User.chat
  )

  public static let peerUser = belongsTo(User.self)
  public var peerUser: QueryInterfaceRequest<User> {
    request(for: Dialog.peerUser)
  }

  public static let chat = belongsTo(
    Chat.self,
    using: ForeignKey(["chatId"], to: ["id"])
  )
  public var chat: QueryInterfaceRequest<Chat> {
    request(for: Dialog.chat)
  }

  public static let folder = belongsTo(DialogFolder.self)
  public var folder: QueryInterfaceRequest<DialogFolder> {
    request(for: Dialog.folder)
  }

  public static let peerThread = belongsTo(
    Chat.self,
    using: ForeignKey(["peerThreadId"], to: ["id"])
  )
  public var peerThread: QueryInterfaceRequest<Chat> {
    request(for: Dialog.peerThread)
  }
}

public extension Dialog {
  init(from: ApiDialog) {
    switch from.peerId {
      case let .user(id):
        peerUserId = id
        peerThreadId = nil
        self.id = Self.getDialogId(peerUserId: id)
      case let .thread(id):
        peerUserId = nil
        peerThreadId = id
        self.id = Self.getDialogId(peerThreadId: id)
    }

    spaceId = from.spaceId
    chatId = from.chatId
    unreadCount = from.unreadCount
    readInboxMaxId = from.readInboxMaxId
    serverReadInboxMaxId = from.readInboxMaxId
    readOutboxMaxId = from.readOutboxMaxId
    pinned = from.pinned
    archived = from.archived
    unreadCount = from.unreadCount
    notificationSettings = nil
    open = from.open ?? false
    openedDate = from.openedDate.map { Date(timeIntervalSince1970: TimeInterval($0)) }
    order = from.order
    pinnedOrder = from.pinnedOrder
    folderId = from.folderId
    chatListHidden = Self.chatListHidden(from: from.chatListHidden, sidebarVisible: from.sidebarVisible)
    followMode = nil
    collapsedMaxId = from.collapsedMaxId
  }

  // Called when user clicks a user for the first time
  init(optimisticForUserId: Int64) {
    let userId = optimisticForUserId

    peerUserId = userId
    peerThreadId = nil
    id = Self.getDialogId(peerUserId: userId)
    spaceId = nil
    unreadCount = nil
    readInboxMaxId = nil
    readOutboxMaxId = nil
    pinned = nil
    draftMessage = nil
    archived = nil
    unreadMark = nil
    unreadCount = nil
    chatId = nil
    notificationSettings = nil
    open = false
    openedDate = nil
    order = nil
    pinnedOrder = nil
    folderId = nil
    chatListHidden = nil
    followMode = nil
    collapsedMaxId = nil
  }

  init(optimisticForChat chat: Chat) {
    if let chatPeerUserId = chat.peerUserId {
      peerUserId = chatPeerUserId
      id = Self.getDialogId(peerUserId: chatPeerUserId)
    } else {
      peerThreadId = chat.id
      id = Self.getDialogId(peerThreadId: chat.id)
    }

    spaceId = chat.spaceId
    unreadCount = 0
    readInboxMaxId = nil
    readOutboxMaxId = nil
    pinned = nil
    draftMessage = nil
    archived = false
    unreadMark = nil
    unreadCount = nil
    chatId = chat.id
    notificationSettings = nil
    open = false
    openedDate = nil
    order = nil
    pinnedOrder = nil
    folderId = nil
    chatListHidden = nil
    followMode = nil
    collapsedMaxId = nil
  }

  /// Callers check `hasKnownPeer` first; `saveFull` does.
  init(from: InlineProtocol.Dialog) {
    switch from.peer.type {
      case let .chat(chat):
        peerUserId = nil
        peerThreadId = chat.chatID
        id = Self.getDialogId(peerThreadId: chat.chatID)
      case let .user(user):
        peerUserId = user.userID
        peerThreadId = nil
        id = Self.getDialogId(peerUserId: user.userID)
      case .none:
        fatalError("Dialog.peer invalid")
    }

    spaceId = from.hasSpaceID ? from.spaceID : nil
    unreadCount = Int(from.unreadCount)
    readInboxMaxId = from.hasReadMaxID ? from.readMaxID : nil
    serverReadInboxMaxId = readInboxMaxId
    readOutboxMaxId = nil
    pinned = from.pinned
    archived = from.archived
    unreadMark = from.unreadMark
    draftMessage = nil
    chatId = from.hasChatID ? from.chatID : nil
    notificationSettings = from.hasNotificationSettings ? from.notificationSettings : nil
    open = from.hasOpen ? from.open : false
    openedDate = from.hasOpenedDate ? Date(timeIntervalSince1970: TimeInterval(from.openedDate)) : nil
    order = from.hasOrder ? from.order : nil
    pinnedOrder = from.hasPinnedOrder ? from.pinnedOrder : nil
    folderId = from.hasFolderID ? from.folderID : nil
    if from.hasChatListHidden {
      chatListHidden = from.chatListHidden
    } else if from.hasSidebarVisible {
      chatListHidden = from.sidebarVisible ? nil : true
    } else {
      chatListHidden = nil
    }
    followMode = from.hasFollowMode ? from.followMode : nil
    translationEnabled = from.hasTranslationEnabled ? from.translationEnabled : nil
    collapsedMaxId = from.hasCollapsedMaxID ? from.collapsedMaxID : nil
    if let counts = from.activityCounts {
      setActivityCounts(counts)
    }
  }

  static func getDialogId(peerUserId: Int64) -> Int64 {
    peerUserId
  }

  static func getDialogId(peerThreadId: Int64) -> Int64 {
    if peerThreadId < 500 {
      peerThreadId
    } else {
      peerThreadId * -1
    }
  }

  static func getDialogId(peerId: Peer) -> Int64 {
    switch peerId {
      case let .user(id):
        Self.getDialogId(peerUserId: id)
      case let .thread(id):
        Self.getDialogId(peerThreadId: id)
    }
  }

  var peerId: Peer {
    if let peerUserId {
      .user(id: peerUserId)
    } else if let peerThreadId {
      .thread(id: peerThreadId)
    } else {
      fatalError("One of peerUserId or peerThreadId must be set")
    }
  }
}

public extension Dialog {
  static var previewDm: Self {
    Self(
      id: 1,
      peerUserId: 1,
      peerThreadId: nil,
      spaceId: nil,
      unreadCount: nil,
      readInboxMaxId: nil,
      readOutboxMaxId: nil,
      pinned: false,
      draftMessage: nil,
      archived: false,
      chatId: nil,
      unreadMark: nil,
      notificationSettings: nil,
      open: false,
      openedDate: nil,
      order: nil,
      pinnedOrder: nil,
      chatListHidden: nil,
      followMode: nil
    )
  }

  static var previewThread: Self {
    Self(
      id: 1,
      peerUserId: nil,
      peerThreadId: 1,
      spaceId: nil,
      unreadCount: nil,
      readInboxMaxId: nil,
      readOutboxMaxId: nil,
      pinned: false,
      draftMessage: nil,
      archived: false,
      chatId: nil,
      unreadMark: nil,
      notificationSettings: nil,
      open: false,
      openedDate: nil,
      order: nil,
      pinnedOrder: nil,
      chatListHidden: nil,
      followMode: nil
    )
  }
}

// MARK: - Save

public enum DialogSaveError: Error {
  /// A dialog whose peer kind this app version doesn't know, from a newer server.
  case unknownPeer
}

public extension ApiDialog {
  @discardableResult
  func saveFull(
    _ db: Database
  )
    throws -> Dialog
  {
    let existing = try? Dialog.fetchOne(db, id: Dialog.getDialogId(peerId: peerId))

    var dialog = Dialog(from: self)
    try dialog.clearMissingOptionalReferences(db)

    if let existing {
      dialog.draftMessage = existing.draftMessage
      dialog.notificationSettings = existing.notificationSettings
      if open == nil {
        dialog.open = existing.open
      }
      if open == false {
        dialog.openedDate = nil
        dialog.order = nil
      } else if openedDate == nil {
        dialog.openedDate = existing.openedDate
      }
      if open != false, order == nil {
        dialog.order = existing.order
      }
      if pinnedOrder == nil {
        dialog.pinnedOrder = existing.pinnedOrder
      }
      if folderId == nil {
        dialog.folderId = existing.folderId
      }
      if chatListHidden == nil, sidebarVisible == nil {
        dialog.chatListHidden = existing.chatListHidden
      }
      dialog.followMode = existing.followMode
      dialog.translationEnabled = existing.translationEnabled
      dialog.translationLegacyImportPending = existing.translationLegacyImportPending
      dialog.copyActivityCounts(from: existing)
      // This shape carries no unread mark.
      dialog.unreadMark = existing.unreadMark
      let needsServerCount = try dialog.mergeReadState(
        db, over: existing, serverCount: unreadCount,
        countPoint: Dialog.countPoint(db, peerId: existing.peerId, sequence: nil)
      )
      try dialog.save(db)
      if needsServerCount { dialog.askForServerCount(db) }
    } else {
      try dialog.save(db, onConflict: .replace)
    }

    Dialog.logUnreadDropFromServer(before: existing, after: dialog)
    return dialog
  }
}

public extension InlineProtocol.Dialog {
  /// A peer this app version knows (a newer server may send kinds it doesn't).
  var hasKnownPeer: Bool {
    peer.type != nil
  }

  @discardableResult
  /// - Parameters:
  ///   - preservingExistingReadState: leaves the read cursor, mark and activity to the user's own updates.
  ///   - unreadCountIsOrdered: the chat snapshot that came with this dialog is at exactly
  ///     the local chat cursor, so its unread count covers the same messages this device applied.
  ///     Any other count may include messages still on their way, so the local one stays.
  /// - Throws: `DialogSaveError.unknownPeer` for a peer kind this version can't store.
  func saveFull(
    _ db: Database,
    preservingExistingReadState: Bool = false,
    unreadCountIsOrdered: Bool = false
  )
    throws -> Dialog
  {
    guard hasKnownPeer else { throw DialogSaveError.unknownPeer }
    let existing = try? Dialog.fetchOne(db, id: Dialog.getDialogId(peerId: peer.toPeer()))
    if let existing {
      var newDialog = Dialog(from: self)
      try newDialog.clearMissingOptionalReferences(db)
      newDialog.draftMessage = existing.draftMessage
      if !hasNotificationSettings {
        newDialog.notificationSettings = existing.notificationSettings
      }
      if !hasOpen {
        newDialog.open = existing.open
      }
      if hasOpen, open == false {
        newDialog.openedDate = nil
        newDialog.order = nil
      } else if !hasOpenedDate {
        newDialog.openedDate = existing.openedDate
      }
      if !(hasOpen && open == false), !hasOrder {
        newDialog.order = existing.order
      }
      if !hasPinnedOrder {
        newDialog.pinnedOrder = existing.pinnedOrder
      }
      if !hasChatListHidden, !hasSidebarVisible {
        newDialog.chatListHidden = existing.chatListHidden
      }
      if !hasTranslationEnabled {
        newDialog.translationEnabled = existing.translationEnabled
        newDialog.translationLegacyImportPending = existing.translationLegacyImportPending
      } else {
        // Any authoritative value satisfies the import, including an explicit
        // disable chosen on an already-updated device.
        newDialog.translationLegacyImportPending = false
      }
      if !hasFollowMode {
        newDialog.followMode = existing.followMode
      }
      if activityCounts == nil || preservingExistingReadState {
        newDialog.copyActivityCounts(from: existing)
      }
      // Like Telegram resetting a peer's read state only from a dialog whose pts matches local state.
      let countsThisChat = existing.chatId == nil || existing.chatId == newDialog.chatId
      let needsServerCount = try newDialog.mergeReadState(
        db, over: existing,
        serverCount: hasUnreadCount && unreadCount >= 0 && countsThisChat ? Int(unreadCount) : nil,
        countPoint: unreadCountIsOrdered ? .same
          : preservingExistingReadState ? .other
          : Dialog.countPoint(db, peerId: existing.peerId, sequence: nil),
        keepsCursor: preservingExistingReadState
      )
      if preservingExistingReadState {
        newDialog.readOutboxMaxId = existing.readOutboxMaxId
      }
      if let activityCounts, !preservingExistingReadState {
        try newDialog.applySnapshotActivityCounts(db, activityCounts, existing: existing)
      }
      try newDialog.save(db, onConflict: .replace)
      if needsServerCount { newDialog.askForServerCount(db) }
      Dialog.logUnreadDropFromServer(before: existing, after: newDialog)
      return newDialog
    } else {
      var newDialog = Dialog(from: self)
      try newDialog.clearMissingOptionalReferences(db)
      if let activityCounts {
        try newDialog.applyServerActivityCounts(db, activityCounts)
      }
      try newDialog.save(db, onConflict: .replace)
      // The chat was applied here before without a dialog, up to another point than this count.
      if !unreadCountIsOrdered, try Dialog.countPoint(db, peerId: newDialog.peerId, sequence: nil) == .other {
        newDialog.askForServerCount(db)
      }
      return newDialog
    }
  }
}

private extension Dialog {
  static func logUnreadDropFromServer(before: Dialog?, after: Dialog) {
    guard let before else { return }

    let beforeUnread = before.unreadCount ?? 0
    let afterUnread = after.unreadCount ?? 0
    let unreadDropped = afterUnread < beforeUnread
    let markCleared = before.unreadMark == true && after.unreadMark != true
    guard unreadDropped || markCleared else { return }

    let beforeReadMax = before.readInboxMaxId.map(String.init) ?? "nil"
    let afterReadMax = after.readInboxMaxId.map(String.init) ?? "nil"
    let beforeMark = before.unreadMark.map(String.init) ?? "nil"
    let afterMark = after.unreadMark.map(String.init) ?? "nil"
    unreadDiagnosticsLog.info(
      "[UnreadDiag] server_dialog_unread_drop peer=\(after.id) unread=\(beforeUnread)->\(afterUnread) readMax=\(beforeReadMax)->\(afterReadMax) mark=\(beforeMark)->\(afterMark) open=\(before.open)->\(after.open)"
    )
  }

  mutating func clearMissingOptionalReferences(_ db: Database) throws {
    if let spaceId, try Space.fetchOne(db, id: spaceId) == nil {
      self.spaceId = nil
    }
    if let folderId, try DialogFolder.fetchOne(db, id: folderId) == nil {
      self.folderId = nil
    }
  }
}

public extension Dialog {
  static func chatListHidden(from chatListHidden: Bool?, sidebarVisible: Bool?) -> Bool? {
    if let chatListHidden {
      return chatListHidden
    }

    guard let sidebarVisible else {
      return nil
    }

    return sidebarVisible ? nil : true
  }

  static let catalogActiveSQL = """
  NOT EXISTS (
    SELECT 1
    FROM "dialogCatalogExclusion"
    WHERE "dialogCatalogExclusion"."dialogId" = "dialog"."id"
  )
  """
  static let chatListVisibilitySQL =
    "((\"dialog\".\"chatListHidden\" IS NULL OR \"dialog\".\"chatListHidden\" = 0) AND \(catalogActiveSQL))"
  /// Joins the chat a chat list row is drawn from. A dialog without one is never rendered, so
  /// anything counting chat list rows (the app badge) joins the same way.
  static let chatListChatJoinSQL =
    #"JOIN "chat" ON "chat"."id" = COALESCE("dialog"."chatId", "dialog"."peerThreadId")"#
  static let sidebarInboxVisibilitySQL =
    "(\(chatListVisibilitySQL) AND (\"dialog\".\"open\" = 1 OR \"dialog\".\"pinned\" = 1))"
  /// SQL predicate: the dialog's own notification mode is "none" (muted).
  /// `notificationSettings` holds a serialized `DialogNotificationSettings`; `mode` is field 1 (a varint)
  /// and protobuf writes it first, so a muted blob starts with tag `0x08` and `MODE_NONE` (3).
  /// NULL or an empty blob follows the global setting and is not muted.
  static let mutedSQL = #"COALESCE(substr("dialog"."notificationSettings", 1, 2) = X'0803', 0)"#
  /// SQL predicate for accent/prominent unread state. Queries must join `chat` as `"chat"`.
  /// Muted chats are never prominent, so they stay out of the Dock badge and accent dots.
  static let prominentUnreadSQL = """
  (
    (
      "dialog"."peerUserId" IS NOT NULL
      OR COALESCE("dialog"."followMode" = 'following', 0)
      OR COALESCE("chat"."type" = 'private', 0)
    )
    AND NOT \(mutedSQL)
  )
  """
  static let unreadSQL = """
  (
    COALESCE("dialog"."unreadCount", 0) > 0
    OR "dialog"."unreadMark" = 1
  )
  """
  /// SQL predicate for the app badge (iOS icon, macOS Dock): the chats the chat list shows in blue.
  /// A prominent unread chat, or any chat with an unseen mention or reply, muted or not.
  /// Queries must join `chat` as `"chat"`. The server mirrors this in `getAppBadgeCount`.
  static let appBadgeSQL = """
  (
    (\(unreadSQL) AND \(prominentUnreadSQL))
    OR COALESCE("dialog"."unreadMentionsCount", 0) > 0
  )
  """

  /// Number of chat list rows counted by `appBadgeSQL`.
  static func fetchAppBadgeCount(_ db: Database) throws -> Int {
    try Int.fetchOne(db, sql: """
      SELECT COUNT(*)
      FROM "dialog"
      \(chatListChatJoinSQL)
      WHERE \(chatListVisibilitySQL)
        AND ("dialog"."archived" IS NULL OR "dialog"."archived" = 0)
        AND \(appBadgeSQL)
      """) ?? 0
  }

  static func nextSidebarOrder(_ db: Database) throws -> String {
    try sidebarOrder(db, placement: .bottom)
  }

  static func sidebarOrder(
    _ db: Database,
    placement: DialogOpenPlacement
  ) throws -> String {
    let direction = placement == .top ? "ASC" : "DESC"
    let edge = try SQLRequest<String>(sql: """
      SELECT "order" FROM (
        SELECT "order"
        FROM "dialog"
        WHERE "order" IS NOT NULL
          AND "open" = 1
          AND ("pinned" IS NULL OR "pinned" = 0)
          AND "folderId" IS NULL
        UNION ALL
        SELECT "order" FROM "dialogFolder"
        WHERE "pinnedOrder" IS NULL
      )
      ORDER BY "order" \(direction)
      LIMIT 1
      """).fetchOne(db)
    switch placement {
    case .top:
      return FractionalIndex.before(edge)
    case .bottom:
      return FractionalIndex.after(edge)
    }
  }

  static func nextPinnedOrder(_ db: Database) throws -> String {
    let edge = try SQLRequest<String>(sql: """
      SELECT "pinnedOrder" FROM (
        SELECT "pinnedOrder"
        FROM "dialog"
        WHERE "pinnedOrder" IS NOT NULL
          AND "pinned" = 1
        UNION ALL
        SELECT "pinnedOrder"
        FROM "dialogFolder"
        WHERE "pinnedOrder" IS NOT NULL
      )
      ORDER BY "pinnedOrder" DESC
      LIMIT 1
      """).fetchOne(db)
    return FractionalIndex.after(edge)
  }

  static func applyingChatListVisibilityFilter<T: DerivableRequest>(_ request: T) -> T {
    request.filter(sql: chatListVisibilitySQL)
  }

  static func catalogActive() -> QueryInterfaceRequest<Dialog> {
    filter(sql: catalogActiveSQL)
  }

  static func get(peerId: Peer) -> QueryInterfaceRequest<Dialog> {
    Dialog
      .filter(
        Column("id") == Dialog.getDialogId(peerId: peerId)
      )
  }

  static func sidebarSpaceChatItemQuery(spaceId: Int64) -> QueryInterfaceRequest<SpaceChatItem> {
    applyingChatListVisibilityFilter(
      spaceChatItemQuery()
        .filter(Columns.spaceId == spaceId)
    )
  }

  // use for array fetches
  static func spaceChatItemQuery() -> QueryInterfaceRequest<SpaceChatItem> {
    // chat through dialog thread
    including(
      optional: Dialog.peerThread
        .including(
          optional: Chat.lastMessage.including(
            optional: Message.from.forKey("from")
              .including(
                all: User.photos
                  .forKey("profilePhoto")
              )
          )
          .including(all: Message.translations.forKey("translations"))
          .including(
            optional: Message.photo
              .forKey("photoInfo")
              .including(all: Photo.sizes.forKey(PhotoInfo.CodingKeys.sizes))
          )
          .including(optional: Message.document.forKey("document"))
        )
    )

    // user info
    .including(
      optional: Dialog.peerUser.forKey("userInfo")
        .including(all: User.photos.forKey("profilePhoto"))
        .including(optional: User.focusStatus.forKey("focus"))
    )
    // chat through user
    .including(optional: Dialog.peerUserChat)
    .asRequest(of: SpaceChatItem.self)
  }

  static func spaceChatItemQueryForUser() -> QueryInterfaceRequest<SpaceChatItem> {
    // user info
    including(
      optional: Dialog.peerUser.forKey("userInfo")
        .including(all: User.photos.forKey("profilePhoto"))
        .including(optional: User.focusStatus.forKey("focus"))
    )
    // chat through user
    .including(
      optional: Dialog.peerUserChat
        .including(
          optional: Chat.lastMessage.including(
            optional: Message.from.forKey("from")
              .including(
                all: User.photos
                  .forKey("profilePhoto")
              )
          )
          .including(all: Message.translations.forKey("translations"))
          .including(
            optional: Message.photo
              .forKey("photoInfo")
              .including(all: Photo.sizes.forKey(PhotoInfo.CodingKeys.sizes))
          )
          .including(optional: Message.document.forKey("document"))
        )
    )
    .asRequest(of: SpaceChatItem.self)
  }

  static func spaceChatItemQueryForChat() -> QueryInterfaceRequest<SpaceChatItem> {
    // chat through dialog thread
    including(
      optional: Dialog.peerThread
        .including(
          optional: Chat.lastMessage.including(
            optional: Message.from.forKey("from")
              .including(
                all: User.photos
                  .forKey("profilePhoto")
              )
          )
          .including(all: Message.translations.forKey("translations"))
          .including(
            optional: Message.photo
              .forKey("photoInfo")
              .including(all: Photo.sizes.forKey(PhotoInfo.CodingKeys.sizes))
          )
          .including(optional: Message.document.forKey("document"))
        )
    )

    .asRequest(of: SpaceChatItem.self)
  }
}

public extension Dialog {
  /// Deletes this dialog and its associated chat (and all messages) from the local database.
  /// - Throws: Any database error.
  func deleteFromLocalDatabase() async throws {
    try await AppDatabase.shared.dbWriter.write { db in
      try SyncRemovalRevision.advance(db)
      // Use peerId to fetch the associated chat
      if var chat = try Chat.getByPeerId(db: db, peerId: self.peerId) {
        chat.lastMsgId = nil
        try chat.save(db)
        try Message.filter(Column("chatId") == chat.id).deleteAll(db)
        try Chat.filter(Column("id") == chat.id).deleteAll(db)
      }
      // Delete the dialog itself
      try Dialog.filter(Column("id") == self.id).deleteAll(db)
    }
  }
}

// MARK: - Activity counts

public extension InlineProtocol.Dialog {
  /// Unread mention and reaction counts, or nil when the server did not compute them.
  var activityCounts: ActivityCounts? {
    guard hasUnreadMentionsCount || hasUnreadReactionsCount else { return nil }
    return ActivityCounts(mentions: Int(max(0, unreadMentionsCount)), reactions: Int(max(0, unreadReactionsCount)))
  }
}

public extension Dialog {
  func activityCount(_ kind: ChatActivityItem.Kind) -> Int? {
    kind == .mention ? unreadMentionsCount : unreadReactionsCount
  }

  mutating func setActivityCount(_ kind: ChatActivityItem.Kind, _ value: Int) {
    if kind == .mention { unreadMentionsCount = value } else { unreadReactionsCount = value }
  }

  mutating func setActivityCounts(_ counts: ActivityCounts) {
    unreadMentionsCount = counts.mentions
    unreadReactionsCount = counts.reactions
  }

  /// Stores server counts minus rows this device already read but the server has not
  /// confirmed yet, and drops local rows of kinds the server reports as empty.
  mutating func applyServerActivityCounts(_ db: Database, _ counts: ActivityCounts) throws {
    guard let chatId else {
      setActivityCounts(counts)
      return
    }
    setActivityCounts(try ChatActivityItem.displayedCounts(db, chatId: chatId, server: counts))
  }

  /// Counts from a dialog snapshot (getChats, getChat, sync sidecars) are not ordered with the
  /// activity stream. While this device has reads in flight they could already exclude a row
  /// that is still pending here, so keep the stream's counts until those reads are confirmed.
  /// Telegram skips its counter re-sync for a peer with running consume operations the same way.
  mutating func applySnapshotActivityCounts(_ db: Database, _ counts: ActivityCounts, existing: Dialog) throws {
    if let chatId, try !ChatActivityItem.pendingCounts(db, chatId: chatId).isEmpty {
      copyActivityCounts(from: existing)
      return
    }
    try applyServerActivityCounts(db, counts)
  }

  mutating func copyActivityCounts(from other: Dialog) {
    unreadMentionsCount = other.unreadMentionsCount
    unreadReactionsCount = other.unreadReactionsCount
  }
}
