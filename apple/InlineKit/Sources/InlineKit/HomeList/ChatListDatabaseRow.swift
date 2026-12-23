import GRDB

/// Indexed decoder for the fixed chat-list SELECT layout.
///
/// GRDB's name-based Row subscript performs a case-insensitive column lookup for every access.
/// Snapshot projection reads dozens of values per dialog, so resolving that layout repeatedly was
/// the dominant named cost in the physical-device trace. This wrapper keeps the SQL readable while
/// making every per-row value access an O(1) integer subscript.
struct ChatListDatabaseRow {
  enum Column: Int, CaseIterable {
    case dialogID
    case peerUserID
    case peerThreadID
    case chatID
    case parentChatID
    case spaceID
    case spaceName
    case parentChatTitle
    case parentChatType
    case parentPeerFirstName
    case parentPeerLastName
    case parentPeerEmail
    case parentPeerUsername
    case parentPeerPhoneNumber
    case unreadCount
    case unreadMark
    case unreadMentionsCount
    case unreadReactionsCount
    case isArchived
    case isPinned
    case isOpen
    case openedDate
    case normalOrder
    case pinnedOrder
    case folderID
    case followMode
    case isMuted
    case chatCreatedBy
    case chatIsPublic
    case chatDate
    case chatType
    case chatTitle
    case chatEmoji
    case parentMessageID
    case peerFirstName
    case peerLastName
    case peerEmail
    case peerUsername
    case peerIsBotOnline
    case peerPhoneNumber
    case profileFileID
    case profileFileUniqueID
    case profileCDNURL
    case profileLocalPath
    case profilePhotoID
    case profileStrippedThumb
    case profilePhotoTransparent
    case lastMessageID
    case lastMessageDate
    case lastMessageText
    case lastMessageRevision
    case lastMessageIsSticker
    case lastMessageFileID
    case lastMessagePhotoID
    case lastMessageVideoID
    case lastMessageDocumentID
    case lastMessageContentPayload
    case lastMessageRepliedToID
    case lastMessageEntities
    case lastMessageTranslation
    case lastDocumentFileName
    case lastVideoIsAnimated
    case senderFirstName
    case senderLastName
    case senderEmail
    case senderUsername
    case senderPhoneNumber
    case senderID
    case senderProfileFileID
    case senderProfileFileUniqueID
    case senderProfileCDNURL
    case senderProfileLocalPath
    case senderProfilePhotoID
    case senderProfileStrippedThumb
    case senderProfilePhotoTransparent
    case draftText
    case draftRevision
    case draftHasAttachments
    case legacyDraftMessage
    case anchorMessageText
    case anchorMessageID
    case anchorMessageIsSticker
    case anchorMessageFileID
    case anchorMessagePhotoID
    case anchorMessageVideoID
    case anchorMessageDocumentID
    case anchorDocumentFileName
    case anchorVideoIsAnimated
    case anchorMessageContentPayload
  }

  private let row: Row

  init(_ row: Row) {
    self.row = row
  }

  subscript<Value: DatabaseValueConvertible>(_ column: Column) -> Value {
    row[column.rawValue]
  }

  #if DEBUG
  static func validateLayout(of row: Row) {
    let actual = Array(row.columnNames)
    let expected = Column.allCases.map { String(describing: $0) }
    precondition(
      actual == expected,
      "Chat-list SQL/decoder column mismatch. Expected \(expected), received \(actual)."
    )
  }
  #endif
}
