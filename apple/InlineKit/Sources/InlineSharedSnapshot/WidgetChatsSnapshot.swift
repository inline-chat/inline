import Foundation
import InlineNotificationFence

/// What the home and lock screen widgets show: recent chats, the people and agents to start
/// threads with, and the spaces a widget can be narrowed to. Widgets pick and order rows from
/// this at render time, per their own configuration.
///
/// The app writes it from its database. The notification service extension and background sync
/// pushes patch it in place between app runs (`applyIncomingMessage`, `applyRead`), so the
/// widgets follow new messages and reads from other devices without the app opening.
public struct WidgetChatsSnapshot: SharedSnapshotPayload, Equatable {
  public static let kind = "widget-chats"
  public static let schemaVersion = 2
  /// WidgetKit kinds, for timeline reloads from the app and its extensions.
  public static let widgetKind = "chat.inline.widget.chats"
  public static let chatWidgetKind = "chat.inline.widget.chat"
  public static let peopleWidgetKind = "chat.inline.widget.people"
  public static let allWidgetKinds = [widgetKind, chatWidgetKind, peopleWidgetKind]

  /// Most recent chats always kept, for the Recent list and for picking a chat in configuration.
  /// Pinned chats, chats placed widgets chose, and each list's first rows are kept on top of
  /// these (see `WidgetSnapshotRetention`).
  public static let maximumChatCount = 40
  /// People and agents kept by recency; people placed widgets chose are kept on top of these.
  public static let maximumPeopleCount = 16
  /// Rows kept for each list the Inbox widget can show: the large widget's row count.
  public static let rowsPerList = 6
  /// Unread chats kept, so the Unread list and reads from other devices find them.
  public static let maximumUnreadChatCount = 100

  /// Unarchived chats, most recent activity first. Pinned chats are not hoisted; widgets that
  /// want them first sort by `pinnedRank`.
  public var chats: [WidgetChat]
  /// The user's agents first, then people they talk to most recently, then people placed
  /// widgets chose.
  public var people: [WidgetPerson]
  /// Spaces that appear in `chats`, for the Inbox widget's space filter.
  public var spaces: [WidgetSpace]
  /// Unarchived chats with unread messages, across the whole list (not only `chats`).
  public var unreadChatCount: Int
  /// Opens the new thread composer, in the app's own URL scheme.
  public var newThreadLink: String?

  public init(
    chats: [WidgetChat],
    people: [WidgetPerson] = [],
    spaces: [WidgetSpace] = [],
    unreadChatCount: Int,
    newThreadLink: String? = nil
  ) {
    self.chats = chats
    self.people = people
    self.spaces = spaces
    self.unreadChatCount = unreadChatCount
    self.newThreadLink = newThreadLink
  }

  public func chat(id: Int64) -> WidgetChat? {
    chats.first { $0.id == id }
  }

  public func chat(key: String) -> WidgetChat? {
    chats.first { $0.key == key }
  }

  public func person(userID: Int64) -> WidgetPerson? {
    people.first { $0.userID == userID }
  }

  // MARK: - Patches between app runs

  /// A message that arrived while the app was not running. Moves its chat to the top with the new
  /// preview and one more unread. A chat the snapshot doesn't hold yet is added from the
  /// notification's own title. Nothing is dropped to make room: a dropped chat could be pinned
  /// or chosen in a widget, and the app's next full write trims the list again.
  /// Returns false when nothing changed.
  @discardableResult
  public mutating func applyIncomingMessage(_ message: WidgetIncomingMessage) -> Bool {
    let existing = chats.firstIndex { $0.chatID == message.chatID }
      // A direct message the app wrote before it knew the chat's ID: match it by the person.
      ?? (message.isThread ? nil : chats.firstIndex { $0.kind == .user && $0.chatID == nil && $0.peerUserID != nil && $0.peerUserID == message.senderID })
    if let index = existing {
      var chat = chats.remove(at: index)
      if let last = chat.lastMessageID, last >= message.messageID {
        chats.insert(chat, at: index)
        return false
      }
      let wasUnread = chat.isUnread
      if chat.chatID == nil { chat.chatID = message.chatID }
      chat.preview = message.text
      chat.senderName = chat.kind == .thread ? message.senderName : nil
      chat.isDraft = false
      chat.date = message.date
      chat.lastMessageID = message.messageID
      chat.unreadCount += 1
      chat.isUnread = true
      chats.insert(chat, at: 0)
      if !wasUnread { unreadChatCount += 1 }
      return true
    }

    let kind: WidgetChat.Kind = message.isThread ? .thread : .user
    let title = message.chatTitle.trimmingCharacters(in: .whitespacesAndNewlines)
    chats.insert(
      WidgetChat(
        id: -message.chatID,
        chatID: message.chatID,
        kind: kind,
        peerUserID: message.isThread ? nil : message.senderID,
        title: title.isEmpty ? (message.senderName ?? "") : title,
        preview: message.text,
        senderName: message.isThread ? message.senderName : nil,
        date: message.date,
        lastMessageID: message.messageID,
        unreadCount: 1,
        isUnread: true,
        emoji: message.threadEmoji,
        initials: WidgetChat.initials(for: title.isEmpty ? (message.senderName ?? "") : title),
        avatarPath: message.isThread ? nil : people.first { $0.userID == message.senderID }?.avatarPath,
        deepLink: message.deepLink
      ),
      at: 0
    )
    unreadChatCount += 1
    return true
  }

  /// The chat was read up to `messageID` on another device. Clears its unread state when that
  /// covers the last message the snapshot knows. Returns false when nothing changed.
  @discardableResult
  public mutating func applyRead(chatID: Int64, upToMessageID messageID: Int64) -> Bool {
    guard let index = chats.firstIndex(where: { $0.chatID == chatID }), chats[index].isUnread else {
      return false
    }
    if let last = chats[index].lastMessageID, last > messageID { return false }
    chats[index].unreadCount = 0
    chats[index].isUnread = false
    unreadChatCount = max(0, unreadChatCount - 1)
    return true
  }

  /// Reads from the user's other devices, as notification sync ops carry them.
  @discardableResult
  public mutating func applyReads(_ ops: NotificationSyncOps) -> Bool {
    var changed = false
    for read in ops.reads {
      guard let chatID = WidgetIncomingMessage.chatID(fromThreadIdentifier: read.threadID) else { continue }
      changed = applyRead(chatID: chatID, upToMessageID: read.upToMessageID) || changed
    }
    return changed
  }
}

/// A new message as the notification service extension decrypts it.
public struct WidgetIncomingMessage: Sendable, Equatable {
  public var chatID: Int64
  public var messageID: Int64
  public var isThread: Bool
  public var senderID: Int64?
  public var senderName: String?
  /// The thread's title, or the sender's name for a direct message.
  public var chatTitle: String
  public var text: String
  public var threadEmoji: String?
  public var date: Date
  public var deepLink: String?

  public init(
    chatID: Int64,
    messageID: Int64,
    isThread: Bool,
    senderID: Int64?,
    senderName: String?,
    chatTitle: String,
    text: String,
    threadEmoji: String?,
    date: Date,
    deepLink: String?
  ) {
    self.chatID = chatID
    self.messageID = messageID
    self.isThread = isThread
    self.senderID = senderID
    self.senderName = senderName
    self.chatTitle = chatTitle
    self.text = text
      .components(separatedBy: .newlines)
      .joined(separator: " ")
      .trimmingCharacters(in: .whitespacesAndNewlines)
    self.threadEmoji = threadEmoji
    self.date = date
    self.deepLink = deepLink
  }

  /// `chat_123` as the server writes notification thread IDs.
  public static func chatID(fromThreadIdentifier value: String?) -> Int64? {
    guard let value, value.hasPrefix("chat_") else { return nil }
    return Int64(value.dropFirst("chat_".count))
  }
}

public struct WidgetSpace: Codable, Hashable, Sendable, Identifiable {
  public var id: Int64
  public var name: String

  public init(id: Int64, name: String) {
    self.id = id
    self.name = name
  }
}

/// Someone to start a thread or open a direct message with.
public struct WidgetPerson: Codable, Hashable, Sendable, Identifiable {
  public var userID: Int64
  public var name: String
  /// First name, or the full name when there is none. Fits under an avatar.
  public var shortName: String
  public var initials: String
  public var avatarPath: String?
  public var isBot: Bool
  /// A bot the signed-in user owns: their agent.
  public var isOwnBot: Bool
  /// Opens the direct message.
  public var directMessageLink: String?
  /// Opens the new thread composer with this person mentioned.
  public var newThreadLink: String?

  public var id: Int64 { userID }

  public init(
    userID: Int64,
    name: String,
    shortName: String,
    initials: String,
    avatarPath: String?,
    isBot: Bool,
    isOwnBot: Bool,
    directMessageLink: String?,
    newThreadLink: String?
  ) {
    self.userID = userID
    self.name = name
    self.shortName = shortName
    self.initials = initials
    self.avatarPath = avatarPath
    self.isBot = isBot
    self.isOwnBot = isOwnBot
    self.directMessageLink = directMessageLink
    self.newThreadLink = newThreadLink
  }

  public var avatarURL: URL? {
    SharedSnapshotStore.appGroupFileURL(relativePath: avatarPath)
  }
}

public struct WidgetChat: Codable, Hashable, Sendable, Identifiable {
  public enum Kind: String, Codable, Sendable {
    case user
    case thread
  }

  /// Dialog ID in the app; stable across snapshots. Chats a notification added before the app
  /// wrote them carry the negated chat ID.
  public var id: Int64
  /// Server chat ID; notifications and read syncs name chats by it.
  public var chatID: Int64?
  public var kind: Kind
  /// The other person in a direct message.
  public var peerUserID: Int64?
  public var title: String
  /// Space the chat belongs to, if any.
  public var spaceID: Int64?
  public var spaceName: String?
  /// The thread a reply thread hangs off.
  public var parentTitle: String?
  /// Last message text or draft, single line, without the sender.
  public var preview: String
  /// Last message's sender in a thread ("You" for the user's own messages).
  public var senderName: String?
  /// The preview is the user's unsent draft.
  public var isDraft: Bool
  public var date: Date?
  public var lastMessageID: Int64?
  public var unreadCount: Int
  public var isUnread: Bool
  public var isPinned: Bool
  /// Order among pinned chats, as in the app's list. Lower first.
  public var pinnedRank: Int?
  /// The direct message is with a bot.
  public var isBot: Bool
  public var emoji: String?
  public var initials: String
  /// Avatar exported by the app, relative to the app group container.
  public var avatarPath: String?
  /// Opens the chat in the app that wrote the snapshot (its own URL scheme).
  public var deepLink: String?

  public init(
    id: Int64,
    chatID: Int64? = nil,
    kind: Kind,
    peerUserID: Int64? = nil,
    title: String,
    spaceID: Int64? = nil,
    spaceName: String? = nil,
    parentTitle: String? = nil,
    preview: String,
    senderName: String? = nil,
    isDraft: Bool = false,
    date: Date?,
    lastMessageID: Int64? = nil,
    unreadCount: Int,
    isUnread: Bool,
    isPinned: Bool = false,
    pinnedRank: Int? = nil,
    isBot: Bool = false,
    emoji: String?,
    initials: String,
    avatarPath: String?,
    deepLink: String?
  ) {
    self.id = id
    self.chatID = chatID
    self.kind = kind
    self.peerUserID = peerUserID
    self.title = title
    self.spaceID = spaceID
    self.spaceName = spaceName
    self.parentTitle = parentTitle
    self.preview = preview
    self.senderName = senderName
    self.isDraft = isDraft
    self.date = date
    self.lastMessageID = lastMessageID
    self.unreadCount = unreadCount
    self.isUnread = isUnread
    self.isPinned = isPinned
    self.pinnedRank = pinnedRank
    self.isBot = isBot
    self.emoji = emoji
    self.initials = initials
    self.avatarPath = avatarPath
    self.deepLink = deepLink
  }

  public var avatarURL: URL? {
    SharedSnapshotStore.appGroupFileURL(relativePath: avatarPath)
  }

  /// Names the chat the same way in the app's writes and the notification extension's patches:
  /// the other person for a direct message, the server chat for a thread. The Chat widget is
  /// configured by it.
  public var key: String {
    Self.key(kind: kind, peerUserID: peerUserID, chatID: chatID, id: id)
  }

  public static func key(kind: Kind, peerUserID: Int64?, chatID: Int64?, id: Int64) -> String {
    switch kind {
    case .user: if let peerUserID { return "user:\(peerUserID)" }
    case .thread: if let chatID { return "chat:\(chatID)" }
    }
    return "dialog:\(id)"
  }

  public var deepLinkURL: URL? {
    deepLink.flatMap(URL.init(string:))
  }

  public static func initials(for title: String) -> String {
    let words = title
      .split(whereSeparator: { $0.isWhitespace || $0.isPunctuation })
      .filter { $0.first?.isLetter == true || $0.first?.isNumber == true }
    let letters = words.prefix(2).compactMap(\.first).map { String($0).uppercased() }
    return letters.isEmpty ? "#" : letters.joined()
  }
}

public extension SharedSnapshotStore {
  /// Reads the current snapshot, applies `change`, and writes it back when it changed. For the
  /// app's extensions, which have no database: the app's next full write replaces the result.
  /// Returns true when a new snapshot was written.
  @discardableResult
  func update<Payload: SharedSnapshotPayload>(
    _: Payload.Type,
    _ change: (inout Payload) -> Bool
  ) throws -> Bool {
    guard var payload = read(Payload.self).current?.payload else { return false }
    guard change(&payload) else { return false }
    return try write(payload) == .written
  }
}

#if canImport(WidgetKit) && os(iOS)
import WidgetKit

/// Reloads every Inline widget after the snapshot changed.
public enum WidgetSnapshotReloads {
  public static func reloadAll() {
    for kind in WidgetChatsSnapshot.allWidgetKinds {
      WidgetCenter.shared.reloadTimelines(ofKind: kind)
    }
  }
}
#endif
