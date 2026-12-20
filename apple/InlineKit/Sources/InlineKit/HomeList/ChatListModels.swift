import Foundation

public enum ChatListSort: String, CaseIterable, Codable, Hashable, Sendable {
  case lastUpdated
  case recentlyOpened
}

public enum ChatListFilter: String, CaseIterable, Codable, Hashable, Sendable {
  case all
  case unread
}

public enum ChatListLayoutMode: String, CaseIterable, Codable, Hashable, Sendable {
  case compact
  case standard
  case large
}

/// The one extra badge a chat row shows beside its unread count, in priority order.
public enum ChatListActivityBadge: String, Codable, Hashable, Sendable {
  /// Someone mentioned you (or a group you're in), or replied to your message.
  case mention
  /// Someone reacted to your message.
  case reaction

  public var accessibilityLabel: String {
    switch self {
      case .mention: String(localized: "Unread mention")
      case .reaction: String(localized: "Unread reaction")
    }
  }

  /// Being addressed stays prominent in a muted chat; reactions follow the chat's mute.
  public var staysProminentWhenMuted: Bool {
    self != .reaction
  }

  /// The badge to show when two rows roll up into one (a collapsed parent and its threads).
  public static func strongest(_ lhs: Self?, _ rhs: Self?) -> Self? {
    lhs == .mention || rhs == .mention ? .mention : (lhs ?? rhs)
  }
}

public enum ChatListProminence: String, Codable, Hashable, Sendable {
  case standard
  case prominent
}

public struct ChatListUserAvatarDescriptor: Codable, Hashable, Sendable {
  public let userID: Int64
  public let firstName: String?
  public let lastName: String?
  public let email: String?
  public let username: String?
  public let stableAvatarIdentity: String?
  /// The current photo's ID; its sizes download by (user, photo ID, size).
  public let profilePhotoID: Int64?
  /// The photo's stripped thumbnail, drawn blurred until a size loads.
  public let profileStrippedThumb: Data?
  /// Some part of the photo is see-through; nil when the server hasn't checked.
  public let profilePhotoTransparent: Bool?
  public let remoteURL: URL?
  public let localURL: URL?
  /// A bot that is online now; drives the avatar's online dot.
  public let isBotOnline: Bool

  public init(
    userID: Int64,
    firstName: String? = nil,
    lastName: String? = nil,
    email: String? = nil,
    username: String? = nil,
    profileFileID: String? = nil,
    profileFileUniqueID: String? = nil,
    profileLocalPath: String? = nil,
    profilePhotoID: Int64? = nil,
    profileStrippedThumb: Data? = nil,
    profilePhotoTransparent: Bool? = nil,
    remoteURL: URL? = nil,
    localURL: URL? = nil,
    isBotOnline: Bool = false
  ) {
    self.userID = userID
    self.isBotOnline = isBotOnline
    self.firstName = firstName
    self.lastName = lastName
    self.email = email
    self.username = username
    self.profilePhotoID = profilePhotoID
    self.profileStrippedThumb = profilePhotoID == nil ? nil : profileStrippedThumb
    self.profilePhotoTransparent = profilePhotoTransparent
    // Matches User.stableAvatarIdentity.
    if let profilePhotoID {
      stableAvatarIdentity = "photo:\(profilePhotoID)"
    } else if let profileFileUniqueID, profileFileUniqueID.isEmpty == false {
      stableAvatarIdentity = "unique:\(profileFileUniqueID)"
    } else if let profileFileID, profileFileID.isEmpty == false {
      stableAvatarIdentity = "id:\(profileFileID)"
    } else if let profileLocalPath, profileLocalPath.isEmpty == false {
      stableAvatarIdentity = "local:\(profileLocalPath)"
    } else {
      stableAvatarIdentity = nil
    }
    self.remoteURL = remoteURL
    self.localURL = localURL
  }
}

public struct ChatListThreadIconDescriptor: Codable, Hashable, Sendable {
  public let emoji: String?
  public let title: String
  public let isReplyThread: Bool

  public init(emoji: String?, title: String, isReplyThread: Bool) {
    self.emoji = emoji
    self.title = title
    self.isReplyThread = isReplyThread
  }
}

public enum ChatListIdentityDescriptor: Codable, Hashable, Sendable {
  case user(ChatListUserAvatarDescriptor)
  case thread(ChatListThreadIconDescriptor)
}

public struct ChatListContentSignature: Codable, Hashable, Sendable {
  public static let empty = Self()

  public let messageID: Int64?
  public let messageRevision: Int64?
  public let draftRevision: Int64?

  public init(
    messageID: Int64? = nil,
    messageRevision: Int64? = nil,
    draftRevision: Int64? = nil
  ) {
    self.messageID = messageID
    self.messageRevision = messageRevision
    self.draftRevision = draftRevision
  }
}

/// A narrow, immutable value consumed by chat-list projection, badges, and actions.
/// Rendering-only descriptors can be added without retaining the source database graph.
public struct ChatListItemSnapshot: Identifiable, Codable, Hashable, Sendable {
  public var id: Peer { peer }

  public let dialogID: Int64
  public let peer: Peer
  public let chatID: Int64
  public let parentChatID: Int64?
  public let spaceID: Int64?
  public let spaceName: String?
  public let parentTitle: String?
  public let title: String
  public let previewSenderName: String?
  public let previewSenderIdentity: ChatListUserAvatarDescriptor?
  public let previewText: String?
  public let translatedPreviewText: String?
  public let timestampText: String?
  public let identity: ChatListIdentityDescriptor?
  public let unreadCount: Int
  public let unreadMark: Bool
  public let unreadMentionsCount: Int
  public let unreadReactionsCount: Int
  public let prominence: ChatListProminence
  public let isOpen: Bool
  public let isPinned: Bool
  public let isFollowed: Bool
  public let isChatListHidden: Bool
  public let isArchived: Bool
  public let lastUpdatedAt: Date?
  public let openedDate: Date?
  public let order: String?
  public let pinnedOrder: String?
  public let folderID: Int64?
  public let chatType: ChatType?
  public let chatCreatedBy: Int64?
  public let chatIsPublic: Bool?
  public let contentSignature: ChatListContentSignature

  public init(
    dialogID: Int64? = nil,
    peer: Peer,
    chatID: Int64,
    parentChatID: Int64? = nil,
    spaceID: Int64? = nil,
    spaceName: String? = nil,
    parentTitle: String? = nil,
    title: String,
    previewSenderName: String? = nil,
    previewSenderIdentity: ChatListUserAvatarDescriptor? = nil,
    previewText: String? = nil,
    translatedPreviewText: String? = nil,
    timestampText: String? = nil,
    identity: ChatListIdentityDescriptor? = nil,
    unreadCount: Int = 0,
    unreadMark: Bool = false,
    unreadMentionsCount: Int = 0,
    unreadReactionsCount: Int = 0,
    prominence: ChatListProminence = .standard,
    isOpen: Bool = false,
    isPinned: Bool = false,
    isFollowed: Bool = false,
    isChatListHidden: Bool = false,
    isArchived: Bool = false,
    lastUpdatedAt: Date? = nil,
    openedDate: Date? = nil,
    order: String? = nil,
    pinnedOrder: String? = nil,
    folderID: Int64? = nil,
    chatType: ChatType? = nil,
    chatCreatedBy: Int64? = nil,
    chatIsPublic: Bool? = nil,
    contentSignature: ChatListContentSignature = .empty
  ) {
    self.dialogID = dialogID ?? Dialog.getDialogId(peerId: peer)
    self.peer = peer
    self.chatID = chatID
    self.parentChatID = parentChatID
    self.spaceID = spaceID
    self.spaceName = spaceName
    self.parentTitle = parentTitle
    self.title = title
    self.previewSenderName = previewSenderName
    self.previewSenderIdentity = previewSenderIdentity
    self.previewText = previewText
    self.translatedPreviewText = translatedPreviewText
    self.timestampText = timestampText
    self.identity = identity
    self.unreadCount = unreadCount
    self.unreadMark = unreadMark
    self.unreadMentionsCount = unreadMentionsCount
    self.unreadReactionsCount = unreadReactionsCount
    self.prominence = prominence
    self.isOpen = isOpen
    self.isPinned = isPinned
    self.isFollowed = isFollowed
    self.isChatListHidden = isChatListHidden
    self.isArchived = isArchived
    self.lastUpdatedAt = lastUpdatedAt
    self.openedDate = openedDate
    self.order = order
    self.pinnedOrder = pinnedOrder
    self.folderID = folderID
    self.chatType = chatType
    self.chatCreatedBy = chatCreatedBy
    self.chatIsPublic = chatIsPublic
    self.contentSignature = contentSignature
  }

  public var isUnread: Bool {
    unreadCount > 0 || unreadMark
  }

  public var activityBadge: ChatListActivityBadge? {
    if unreadMentionsCount > 0 { return .mention }
    if unreadReactionsCount > 0 { return .reaction }
    return nil
  }

  /// Unread messages, a manual unread mark, or unseen activity addressed to you.
  public var needsAttention: Bool {
    isUnread || activityBadge != nil
  }

  /// What the Unread filter shows: unread chats plus chats with an unseen mention or reply.
  /// Reactions alone don't qualify, matching Telegram's unread filters.
  public var matchesUnreadFilter: Bool {
    isUnread || activityBadge == .mention
  }

  public var isProminent: Bool {
    prominence == .prominent
  }

  public var isVisibleInHome: Bool {
    !isChatListHidden && !isArchived
  }

  /// Inbox membership intentionally ignores pin state. A closed pinned chat remains in All Chats.
  public var isInboxMember: Bool {
    isVisibleInHome && isOpen
  }
}
