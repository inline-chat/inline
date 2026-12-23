import Foundation
import GRDB
import InlineProtocol
import Logger

public enum ChatListDatabaseQuery {
  public static func fetchSnapshots(
    _ db: Database,
    spaceID: Int64?,
    includeSpaceChatsInHome: Bool,
    translationLanguage: String,
    includePreviewSenderIdentity: Bool = false,
    includeOpenedDate: Bool = true,
    includeTimestampText: Bool = true,
    now: Date = Date(),
    calendar: Calendar = .autoupdatingCurrent,
    onlyDialogIDs: [Int64]? = nil
  ) throws -> [ChatListItemSnapshot] {
    let request = makeRequest(
      spaceID: spaceID,
      includeSpaceChatsInHome: includeSpaceChatsInHome,
      translationLanguage: translationLanguage,
      includeOpenedDate: includeOpenedDate,
      onlyDialogIDs: onlyDialogIDs
    )

    let rows = try request.fetchAll(db)
    guard rows.isEmpty == false else { return [] }
    #if DEBUG
    ChatListDatabaseRow.validateLayout(of: rows[0])
    #endif
    let hasLocalAvatarPath = rows.contains { rawRow in
      let row = ChatListDatabaseRow(rawRow)
      let peerPath: String? = row[.profileLocalPath]
      let senderPath: String? = row[.senderProfileLocalPath]
      return peerPath?.isEmpty == false
        || (includePreviewSenderIdentity && senderPath?.isEmpty == false)
    }
    let profileCacheDirectory = hasLocalAvatarPath
      ? FileHelpers.getLocalCacheDirectory(for: .photos)
      : nil
    let titleContext = includeTimestampText
      ? ChatListDateFormatter.RowTitleContext(now: now, calendar: calendar)
      : nil
    return rows.compactMap { rawRow in
      makeSnapshot(
        from: ChatListDatabaseRow(rawRow),
        titleContext: titleContext,
        includePreviewSenderIdentity: includePreviewSenderIdentity,
        includeTimestampText: includeTimestampText,
        profileCacheDirectory: profileCacheDirectory
      )
    }
  }

  /// The chat list SQL. `onlyDialogIDs` limits it to those rows, for incremental refreshes.
  static func makeRequest(
    spaceID: Int64?,
    includeSpaceChatsInHome: Bool,
    translationLanguage: String,
    includeOpenedDate: Bool,
    onlyDialogIDs: [Int64]?
  ) -> SQLRequest<Row> {
    // Not reading `openedDate` keeps it out of the tracked region, so callers
    // that ignore it are not invalidated each time a chat is opened.
    let openedDateSQL = includeOpenedDate ? #""dialog"."openedDate""# : "NULL"
    let scope = scopePredicate(
      spaceID: spaceID,
      includeSpaceChatsInHome: includeSpaceChatsInHome
    )
    var arguments = StatementArguments([translationLanguage])
    arguments += scope.arguments
    if let onlyDialogIDs {
      arguments += [ "[" + onlyDialogIDs.map(String.init).joined(separator: ",") + "]" ]
    }
    return SQLRequest<Row>(
      sql: """
      SELECT
        "dialog"."id" AS "dialogID",
        "dialog"."peerUserId" AS "peerUserID",
        "dialog"."peerThreadId" AS "peerThreadID",
        "chat"."id" AS "chatID",
        "chat"."parentChatId" AS "parentChatID",
        COALESCE("dialog"."spaceId", "chat"."spaceId") AS "spaceID",
        "space"."name" AS "spaceName",
        "parentChat"."title" AS "parentChatTitle",
        "parentChat"."type" AS "parentChatType",
        "parentPeerUser"."firstName" AS "parentPeerFirstName",
        "parentPeerUser"."lastName" AS "parentPeerLastName",
        "parentPeerUser"."email" AS "parentPeerEmail",
        "parentPeerUser"."username" AS "parentPeerUsername",
        "parentPeerUser"."phoneNumber" AS "parentPeerPhoneNumber",
        "dialog"."unreadCount" AS "unreadCount",
        "dialog"."unreadMark" AS "unreadMark",
        "dialog"."unreadMentionsCount" AS "unreadMentionsCount",
        "dialog"."unreadReactionsCount" AS "unreadReactionsCount",
        "dialog"."archived" AS "isArchived",
        "dialog"."pinned" AS "isPinned",
        "dialog"."open" AS "isOpen",
        \(openedDateSQL) AS "openedDate",
        "dialog"."order" AS "normalOrder",
        "dialog"."pinnedOrder" AS "pinnedOrder",
        "dialog"."folderId" AS "folderID",
        "dialog"."followMode" AS "followMode",
        \(Dialog.mutedSQL) AS "isMuted",
        "chat"."createdBy" AS "chatCreatedBy",
        "chat"."isPublic" AS "chatIsPublic",

        "chat"."date" AS "chatDate",
        "chat"."type" AS "chatType",
        "chat"."title" AS "chatTitle",
        "chat"."emoji" AS "chatEmoji",
        "chat"."parentMessageId" AS "parentMessageID",

        "peerUser"."firstName" AS "peerFirstName",
        "peerUser"."lastName" AS "peerLastName",
        "peerUser"."email" AS "peerEmail",
        "peerUser"."username" AS "peerUsername",
        COALESCE("peerUser"."bot" = 1 AND "peerUser"."online" = 1, 0) AS "peerIsBotOnline",
        "peerUser"."phoneNumber" AS "peerPhoneNumber",
        "peerUser"."profileFileId" AS "profileFileID",
        "peerUser"."profileFileUniqueId" AS "profileFileUniqueID",
        "peerUser"."profileCdnUrl" AS "profileCDNURL",
        "peerUser"."profileLocalPath" AS "profileLocalPath",
        "peerUser"."profilePhotoId" AS "profilePhotoID",
        "peerUser"."profileStrippedThumb" AS "profileStrippedThumb",
        "peerUser"."profilePhotoTransparent" AS "profilePhotoTransparent",

        "lastMessage"."messageId" AS "lastMessageID",
        "lastMessage"."date" AS "lastMessageDate",
        "lastMessage"."text" AS "lastMessageText",
        "lastMessage"."rev" AS "lastMessageRevision",
        "lastMessage"."isSticker" AS "lastMessageIsSticker",
        "lastMessage"."fileId" AS "lastMessageFileID",
        "lastMessage"."photoId" AS "lastMessagePhotoID",
        "lastMessage"."videoId" AS "lastMessageVideoID",
        "lastMessage"."documentId" AS "lastMessageDocumentID",
        "lastMessage"."contentPayload" AS "lastMessageContentPayload",
        "lastMessage"."repliedToMessageId" AS "lastMessageRepliedToID",
        "lastMessage"."entities" AS "lastMessageEntities",
        "lastTranslation"."translation" AS "lastMessageTranslation",
        "lastDocument"."fileName" AS "lastDocumentFileName",
        (SELECT "isAnimated" FROM "video" WHERE "videoId" = "lastMessage"."videoId") AS "lastVideoIsAnimated",
        "lastSender"."firstName" AS "senderFirstName",
        "lastSender"."lastName" AS "senderLastName",
        "lastSender"."email" AS "senderEmail",
        "lastSender"."username" AS "senderUsername",
        "lastSender"."phoneNumber" AS "senderPhoneNumber",
        "lastSender"."id" AS "senderID",
        "lastSender"."profileFileId" AS "senderProfileFileID",
        "lastSender"."profileFileUniqueId" AS "senderProfileFileUniqueID",
        "lastSender"."profileCdnUrl" AS "senderProfileCDNURL",
        "lastSender"."profileLocalPath" AS "senderProfileLocalPath",
        "lastSender"."profilePhotoId" AS "senderProfilePhotoID",
        "lastSender"."profileStrippedThumb" AS "senderProfileStrippedThumb",
        "lastSender"."profilePhotoTransparent" AS "senderProfilePhotoTransparent",

        "draft2"."text" AS "draftText",
        "draft2"."revision" AS "draftRevision",
        CASE WHEN "draft2"."attachments" IS NULL THEN 0 ELSE 1 END AS "draftHasAttachments",
        "dialog"."draftMessage" AS "legacyDraftMessage",

        "anchorMessage"."text" AS "anchorMessageText",
        "anchorMessage"."messageId" AS "anchorMessageID",
        "anchorMessage"."isSticker" AS "anchorMessageIsSticker",
        "anchorMessage"."fileId" AS "anchorMessageFileID",
        "anchorMessage"."photoId" AS "anchorMessagePhotoID",
        "anchorMessage"."videoId" AS "anchorMessageVideoID",
        "anchorMessage"."documentId" AS "anchorMessageDocumentID",
        "anchorDocument"."fileName" AS "anchorDocumentFileName",
        (SELECT "isAnimated" FROM "video" WHERE "videoId" = "anchorMessage"."videoId") AS "anchorVideoIsAnimated",
        "anchorMessage"."contentPayload" AS "anchorMessageContentPayload"
      FROM "dialog"
      \(Dialog.chatListChatJoinSQL)
      LEFT JOIN "space"
        ON "space"."id" = COALESCE("dialog"."spaceId", "chat"."spaceId")
      LEFT JOIN "chat" AS "parentChat"
        ON "parentChat"."id" = "chat"."parentChatId"
      LEFT JOIN "dialog" AS "parentDialog"
        ON "parentDialog"."chatId" = "parentChat"."id"
      LEFT JOIN "user" AS "parentPeerUser"
        ON "parentPeerUser"."id" = COALESCE("parentDialog"."peerUserId", "parentChat"."peerUserId")
      LEFT JOIN "user" AS "peerUser"
        ON "peerUser"."id" = "dialog"."peerUserId"
      LEFT JOIN "message" AS "lastMessage"
        ON "lastMessage"."chatId" = "chat"."id"
        AND "lastMessage"."messageId" = "chat"."lastMsgId"
      LEFT JOIN "user" AS "lastSender"
        ON "lastSender"."id" = "lastMessage"."fromId"
      LEFT JOIN "translation" AS "lastTranslation"
        ON "lastTranslation"."chatId" = "lastMessage"."chatId"
        AND "lastTranslation"."messageId" = "lastMessage"."messageId"
        AND "lastTranslation"."language" = ?
        AND "lastTranslation"."msgRev" = "lastMessage"."rev"
      LEFT JOIN "document" AS "lastDocument"
        ON "lastDocument"."documentId" = "lastMessage"."documentId"
      LEFT JOIN "draft2"
        ON "draft2"."peerKey" = CASE
          WHEN "dialog"."peerUserId" IS NOT NULL
            THEN 'user_' || CAST("dialog"."peerUserId" AS TEXT)
          ELSE 'thread_' || CAST("dialog"."peerThreadId" AS TEXT)
        END
      LEFT JOIN "message" AS "anchorMessage"
        ON "anchorMessage"."chatId" = "chat"."parentChatId"
        AND "anchorMessage"."messageId" = "chat"."parentMessageId"
      LEFT JOIN "document" AS "anchorDocument"
        ON "anchorDocument"."documentId" = "anchorMessage"."documentId"
      WHERE \(Dialog.chatListVisibilitySQL)
        AND \(scope.sql)
        \(onlyDialogIDs == nil ? "" : #"AND "dialog"."id" IN (SELECT value FROM json_each(?))"#)
      ORDER BY "dialog"."id"
      """,
      arguments: arguments,
      // A handful of SQL variants (scope, openedDate, incremental), each compiled once per connection.
      cached: true
    )
  }

  /// Every table and column any variant of the chat list SQL reads, for change routing.
  static func trackedRegion(_ db: Database) throws -> DatabaseRegion {
    var region = DatabaseRegion()
    for spaceID in [nil, Int64(0)] as [Int64?] {
      let request = makeRequest(
        spaceID: spaceID,
        includeSpaceChatsInHome: true,
        translationLanguage: "en",
        includeOpenedDate: true,
        onlyDialogIDs: nil
      )
      region.formUnion(try request.makePreparedRequest(db, forSingleResult: false).statement.databaseRegion)
    }
    return region
  }

  private static func makeSnapshot(
    from row: ChatListDatabaseRow,
    titleContext: ChatListDateFormatter.RowTitleContext?,
    includePreviewSenderIdentity: Bool,
    includeTimestampText: Bool,
    profileCacheDirectory: URL?
  ) -> ChatListItemSnapshot? {
    let peerUserID: Int64? = row[.peerUserID]
    let peerThreadID: Int64? = row[.peerThreadID]
    let peer: InlineKit.Peer
    if let peerUserID {
      peer = .user(id: peerUserID)
    } else if let peerThreadID {
      peer = .thread(id: peerThreadID)
    } else {
      return nil
    }

    let chatID: Int64 = row[.chatID]
    let chatType: String = row[.chatType]
    let isPrivateChat = chatType == ChatType.privateChat.rawValue
    let parentMessageID: Int64? = row[.parentMessageID]
    let isReplyThread = parentMessageID != nil
    let title: String
    let identity: ChatListIdentityDescriptor

    if let peerUserID {
      let profileCDNURL: String? = row[.profileCDNURL]
      let profileLocalPath: String? = row[.profileLocalPath]
      let descriptor = ChatListUserAvatarDescriptor(
        userID: peerUserID,
        firstName: row[.peerFirstName],
        lastName: row[.peerLastName],
        email: row[.peerEmail],
        username: row[.peerUsername],
        profileFileID: row[.profileFileID],
        profileFileUniqueID: row[.profileFileUniqueID],
        profileLocalPath: profileLocalPath,
        profilePhotoID: row[.profilePhotoID],
        profileStrippedThumb: row[.profileStrippedThumb],
        profilePhotoTransparent: row[.profilePhotoTransparent],
        remoteURL: profileCDNURL.flatMap(URL.init(string:)),
        localURL: preparedAvatarLocalURL(
          path: profileLocalPath,
          directory: profileCacheDirectory
        ),
        isBotOnline: (row[.peerIsBotOnline] as Bool?) ?? false
      )
      title = userDisplayName(
        firstName: descriptor.firstName,
        lastName: descriptor.lastName,
        username: descriptor.username,
        email: descriptor.email,
        phoneNumber: row[.peerPhoneNumber]
      ) ?? "Loading..."
      identity = .user(descriptor)
    } else {
      title = threadTitle(
        rawTitle: row[.chatTitle],
        isReplyThread: isReplyThread,
        anchorPreview: messagePreview(ChatListMessagePreviewInput(
          messageID: row[.anchorMessageID],
          text: row[.anchorMessageText],
          isSticker: row[.anchorMessageIsSticker],
          fileID: row[.anchorMessageFileID],
          photoID: row[.anchorMessagePhotoID],
          videoID: row[.anchorMessageVideoID],
          documentID: row[.anchorMessageDocumentID],
          documentFileName: row[.anchorDocumentFileName],
          contentPayloadData: row[.anchorMessageContentPayload],
          videoIsAnimated: row[.anchorVideoIsAnimated]
        ))
      )
      identity = .thread(
        ChatListThreadIconDescriptor(
          emoji: normalizedEmoji(row[.chatEmoji]),
          title: title,
          isReplyThread: isReplyThread
        )
      )
    }

    let followMode: String? = row[.followMode]
    let isFollowed = followMode == "following"
    let isMuted: Bool = row[.isMuted]
    let draftPreview = makeDraftPreview(
      text: row[.draftText],
      hasAttachments: row[.draftHasAttachments],
      legacyDraftData: row[.legacyDraftMessage]
    )
    let lastMessagePreview = makeLastMessagePreview(row: row, chatType: chatType)
    let lastMessageTranslation: String? = row[.lastMessageTranslation]
    let translatedPreview = singleLineText(lastMessageTranslation)
    let lastMessageDate: Date? = row[.lastMessageDate]
    let chatDate: Date? = row[.chatDate]
    let lastUpdatedAt = lastMessageDate ?? chatDate
    let parentTitle = parentDisplayTitle(row: row)

    return ChatListItemSnapshot(
      dialogID: row[.dialogID],
      peer: peer,
      chatID: chatID,
      parentChatID: row[.parentChatID],
      spaceID: row[.spaceID],
      spaceName: spaceDisplayName(row[.spaceName]),
      parentTitle: parentTitle,
      title: title,
      previewSenderName: draftPreview == nil ? lastMessagePreview?.senderName : nil,
      previewSenderIdentity: draftPreview == nil && includePreviewSenderIdentity
        ? previewSenderIdentity(row: row, profileCacheDirectory: profileCacheDirectory)
        : nil,
      previewText: draftPreview ?? lastMessagePreview?.text,
      translatedPreviewText: draftPreview == nil ? translatedPreview : nil,
      timestampText: titleContext.flatMap { ChatListDateFormatter.rowTitle(for: lastUpdatedAt, context: $0) },
      identity: identity,
      unreadCount: max(row[.unreadCount] ?? 0, 0),
      unreadMark: row[.unreadMark] ?? false,
      unreadMentionsCount: max(row[.unreadMentionsCount] ?? 0, 0),
      unreadReactionsCount: max(row[.unreadReactionsCount] ?? 0, 0),
      prominence: (peerUserID != nil || isPrivateChat || isFollowed) && !isMuted ? .prominent : .standard,
      isOpen: row[.isOpen] ?? false,
      isPinned: row[.isPinned] ?? false,
      isFollowed: isFollowed,
      isChatListHidden: false,
      isArchived: row[.isArchived] ?? false,
      lastUpdatedAt: lastUpdatedAt,
      openedDate: row[.openedDate],
      order: row[.normalOrder],
      pinnedOrder: row[.pinnedOrder],
      folderID: row[.folderID],
      chatType: ChatType(rawValue: chatType),
      chatCreatedBy: row[.chatCreatedBy],
      chatIsPublic: row[.chatIsPublic],
      contentSignature: ChatListContentSignature(
        messageID: row[.lastMessageID],
        messageRevision: row[.lastMessageRevision],
        draftRevision: row[.draftRevision]
      )
    )
  }

  private static func previewSenderIdentity(
    row: ChatListDatabaseRow,
    profileCacheDirectory: URL?
  ) -> ChatListUserAvatarDescriptor? {
    guard let senderID: Int64 = row[.senderID] else { return nil }
    let profileCDNURL: String? = row[.senderProfileCDNURL]
    let profileLocalPath: String? = row[.senderProfileLocalPath]
    return ChatListUserAvatarDescriptor(
      userID: senderID,
      firstName: row[.senderFirstName],
      lastName: row[.senderLastName],
      email: row[.senderEmail],
      username: row[.senderUsername],
      profileFileID: row[.senderProfileFileID],
      profileFileUniqueID: row[.senderProfileFileUniqueID],
      profileLocalPath: profileLocalPath,
      profilePhotoID: row[.senderProfilePhotoID],
      profileStrippedThumb: row[.senderProfileStrippedThumb],
      profilePhotoTransparent: row[.senderProfilePhotoTransparent],
      remoteURL: profileCDNURL.flatMap(URL.init(string:)),
      localURL: preparedAvatarLocalURL(
        path: profileLocalPath,
        directory: profileCacheDirectory
      )
    )
  }

  private static func preparedAvatarLocalURL(path: String?, directory: URL?) -> URL? {
    guard let path, path.isEmpty == false, let directory else { return nil }
    let url = directory.appending(path: path)
    return FileManager.default.fileExists(atPath: url.path) ? url : nil
  }

  private static func makeLastMessagePreview(
    row: ChatListDatabaseRow,
    chatType: String
  ) -> LastMessagePreview? {
    guard let preview = messagePreview(ChatListMessagePreviewInput(
      messageID: row[.lastMessageID],
      text: row[.lastMessageText],
      isSticker: row[.lastMessageIsSticker],
      fileID: row[.lastMessageFileID],
      photoID: row[.lastMessagePhotoID],
      videoID: row[.lastMessageVideoID],
      documentID: row[.lastMessageDocumentID],
      documentFileName: row[.lastDocumentFileName],
      contentPayloadData: row[.lastMessageContentPayload],
      videoIsAnimated: row[.lastVideoIsAnimated],
      repliedToMessageID: row[.lastMessageRepliedToID],
      entities: row[.lastMessageEntities]
    )) else {
      return nil
    }

    guard chatType == ChatType.thread.rawValue else {
      return LastMessagePreview(text: preview, senderName: nil)
    }
    guard let sender = userDisplayName(
      firstName: row[.senderFirstName],
      lastName: row[.senderLastName],
      username: row[.senderUsername],
      email: row[.senderEmail],
      phoneNumber: row[.senderPhoneNumber]
    ) else {
      return LastMessagePreview(text: preview, senderName: nil)
    }
    return LastMessagePreview(text: preview, senderName: sender)
  }

  private struct LastMessagePreview {
    let text: String
    let senderName: String?
  }

  private static func makeDraftPreview(
    text: String?,
    hasAttachments: Bool?,
    legacyDraftData: Data?
  ) -> String? {
    let legacyText = legacyDraftData.flatMap { data in
      try? InlineProtocol.DraftMessage(serializedBytes: data).text
    }
    if let text = singleLineText(text) ?? singleLineText(legacyText) {
      return "Draft: \(text)"
    }
    if hasAttachments == true {
      return "Draft: Attachment"
    }
    return nil
  }

  static func messagePreview(_ input: ChatListMessagePreviewInput) -> String? {
    let payload = input.contentPayloadData.flatMap { data in
      try? Client_MessageContentPayload(serializedBytes: data)
    }
    if let payload, payload.hasServiceMessage,
       let fallback = singleLineText(payload.serviceMessage.fallbackText) {
      return fallback
    }
    if input.repliedToMessageID != nil, let text = input.text,
       let caption = singleLineText(ReplyQuote.caption(afterLeadingQuoteIn: text, entities: input.entities))
    {
      return caption
    }
    if let text = singleLineText(input.text) {
      return text
    }
    if input.isSticker == true {
      return MessagePreviewText.sticker(payload?.hasSticker == true ? payload?.sticker : nil, fallbackEmoji: nil)
    }
    if let payload, payload.hasRemoteVideo {
      return MessagePreviewText.video(isAnimated: payload.remoteVideo.isAnimated, includesEmoji: false)
    }
    if input.fileID != nil { return "File" }
    if input.photoID != nil { return "Photo" }
    if input.videoID != nil {
      return MessagePreviewText.storedVideo(isAnimated: input.videoIsAnimated == true, includesEmoji: false)
    }
    if input.documentID != nil {
      return MessagePreviewText.document(
        fileName: input.documentFileName,
        mimeType: nil
      )
    }
    if payload?.hasVoice == true { return "Voice message" }
    return input.messageID == nil ? nil : "Message"
  }

  private static func threadTitle(
    rawTitle: String?,
    isReplyThread: Bool,
    anchorPreview: String?
  ) -> String {
    if isReplyThread {
      return ReplyThreadTitleFallback.replyTitle(
        rawTitle: rawTitle,
        anchorText: anchorPreview
      )
    }
    return singleLineText(rawTitle) ?? String(localized: "New thread")
  }

  private static func userDisplayName(
    firstName: String?,
    lastName: String?,
    username: String?,
    email: String?,
    phoneNumber: String?
  ) -> String? {
    let directName = [singleLineText(firstName), singleLineText(lastName)]
      .compactMap { $0 }
      .joined(separator: " ")
    return singleLineText(directName)
      ?? singleLineText(username)
      ?? singleLineText(email)
      ?? singleLineText(phoneNumber)
  }

  /// Collapses every run of whitespace and newlines into one space and trims the ends.
  /// One pass over the scalars; most names and titles need no change and are returned as is.
  static func singleLineText(_ value: String?) -> String? {
    guard let value else { return nil }
    var needsRewrite = false
    var previousWasSpace = true
    for scalar in value.unicodeScalars {
      if isSingleLineWhitespace(scalar) {
        if previousWasSpace || scalar != " " {
          needsRewrite = true
          break
        }
        previousWasSpace = true
      } else {
        previousWasSpace = false
      }
    }
    // Already normalized unless empty or ending in a space.
    if needsRewrite == false {
      if value.isEmpty { return nil }
      if previousWasSpace == false { return value }
    }

    var result = String.UnicodeScalarView()
    var pendingSpace = false
    for scalar in value.unicodeScalars {
      if isSingleLineWhitespace(scalar) {
        pendingSpace = result.isEmpty == false
        continue
      }
      if pendingSpace {
        result.append(" ")
        pendingSpace = false
      }
      result.append(scalar)
    }
    return result.isEmpty ? nil : String(result)
  }

  private static func isSingleLineWhitespace(_ scalar: Unicode.Scalar) -> Bool {
    switch scalar.value {
    case 0x20, 0x09 ... 0x0D:
      return true
    case 0 ..< 0x80:
      return false
    default:
      return CharacterSet.whitespacesAndNewlines.contains(scalar)
    }
  }

  private static func normalizedEmoji(_ emoji: String?) -> String? {
    guard let emoji = singleLineText(emoji), let first = emoji.first else { return nil }
    return String(first)
  }

  private static func spaceDisplayName(_ rawName: String?) -> String? {
    guard let rawName, rawName.isEmpty == false else { return nil }
    guard let first = rawName.first, String(first).containsEmoji else {
      return rawName
    }

    let remainder = rawName.dropFirst()
    let name = remainder.first == " " ? remainder.dropFirst() : remainder
    return name.isEmpty ? "Untitled Space" : String(name)
  }

  private static func parentDisplayTitle(row: ChatListDatabaseRow) -> String? {
    let parentChatID: Int64? = row[.parentChatID]
    guard parentChatID != nil else { return nil }

    let parentType: String? = row[.parentChatType]
    if parentType == ChatType.privateChat.rawValue {
      return userDisplayName(
        firstName: row[.parentPeerFirstName],
        lastName: row[.parentPeerLastName],
        username: row[.parentPeerUsername],
        email: row[.parentPeerEmail],
        phoneNumber: row[.parentPeerPhoneNumber]
      ) ?? String(localized: "Direct Message")
    }

    return singleLineText(row[.parentChatTitle]) ?? String(localized: "Chat")
  }

  private static func scopePredicate(
    spaceID: Int64?,
    includeSpaceChatsInHome: Bool
  ) -> (sql: String, arguments: StatementArguments) {
    if let spaceID {
      return (
        """
        (
          COALESCE("dialog"."spaceId", "chat"."spaceId") = ?
          OR "dialog"."peerUserId" IN (
            SELECT "member"."userId"
            FROM "member"
            WHERE "member"."spaceId" = ?
          )
        )
        """,
        StatementArguments([spaceID, spaceID])
      )
    }

    if includeSpaceChatsInHome == false {
      return (
        "COALESCE(\"dialog\".\"spaceId\", \"chat\".\"spaceId\") IS NULL",
        StatementArguments()
      )
    }

    return ("1 = 1", StatementArguments())
  }
}

struct ChatListMessagePreviewInput {
  let messageID: Int64?
  let text: String?
  let isSticker: Bool?
  let fileID: String?
  let photoID: Int64?
  let videoID: Int64?
  let documentID: Int64?
  let documentFileName: String?
  let contentPayloadData: Data?
  var videoIsAnimated: Bool? = nil
  /// With entities, lets a reply's opening quote give way to its caption, like Telegram.
  var repliedToMessageID: Int64? = nil
  var entities: MessageEntities? = nil
}
