import Foundation
import InlineSharedSnapshot

/// The widget sizes Inline draws, independent of WidgetKit so tests can render each one.
public enum WidgetLayout: String, CaseIterable, Sendable {
  case small
  case medium
  case large
  case extraLarge
  case circular
  case rectangular
  case inline

  public var isAccessory: Bool {
    switch self {
    case .circular, .rectangular, .inline: true
    case .small, .medium, .large, .extraLarge: false
    }
  }
}

/// Which chats the Inbox widget lists.
public enum WidgetInboxFilter: Hashable, Sendable {
  /// Everything, most recent activity first.
  case recent
  /// Chats with unread messages, most recent first.
  case unread
  /// Pinned chats in the app's pinned order.
  case pinned
  /// Direct messages only.
  case directMessages
  /// Chats in one space.
  case space(id: Int64, name: String)

  public var title: String {
    switch self {
    case .recent: String(localized: "Recent")
    case .unread: String(localized: "Unread")
    case .pinned: String(localized: "Pinned")
    case .directMessages: String(localized: "Direct Messages")
    case let .space(_, name): name
    }
  }

  public var systemImage: String {
    switch self {
    case .recent: "bubble.left.and.bubble.right.fill"
    case .unread: "circle.inset.filled"
    case .pinned: "pin.fill"
    case .directMessages: "person.2.fill"
    case .space: "square.stack.3d.up.fill"
    }
  }
}

public enum WidgetSelection {
  /// Rows the Inbox widget shows for `filter`, at most `limit`.
  public static func chats(
    in snapshot: WidgetChatsSnapshot,
    filter: WidgetInboxFilter,
    limit: Int
  ) -> [WidgetChat] {
    let chats: [WidgetChat] = switch filter {
    case .recent:
      snapshot.chats
    case .unread:
      snapshot.chats.filter(\.isUnread)
    case .pinned:
      snapshot.chats
        .filter(\.isPinned)
        .sorted { ($0.pinnedRank ?? .max, $0.id) < ($1.pinnedRank ?? .max, $1.id) }
    case .directMessages:
      snapshot.chats.filter { $0.kind == .user }
    case let .space(id, _):
      snapshot.chats.filter { $0.spaceID == id }
    }
    return Array(chats.prefix(max(0, limit)))
  }

  /// The unread count the widget header shows for `filter`.
  public static func unreadCount(in snapshot: WidgetChatsSnapshot, filter: WidgetInboxFilter) -> Int {
    switch filter {
    case .recent, .unread:
      snapshot.unreadChatCount
    case .pinned, .directMessages, .space:
      chats(in: snapshot, filter: filter, limit: .max).count(where: \.isUnread)
    }
  }

  /// Rows that fit each Inbox size.
  public static func rowCapacity(for layout: WidgetLayout) -> Int {
    switch layout {
    case .small, .circular, .rectangular, .inline: 1
    case .medium: 3
    case .large: 6
    case .extraLarge: 6
    }
  }

  /// People the People widget shows: the configured ones in their order, or else agents first
  /// and then recent contacts.
  public static func people(
    in snapshot: WidgetChatsSnapshot,
    chosen userIDs: [Int64],
    limit: Int
  ) -> [WidgetPerson] {
    let people = if userIDs.isEmpty {
      snapshot.people
    } else {
      userIDs.compactMap(snapshot.person(userID:))
    }
    return Array(people.prefix(max(0, limit)))
  }

  public static func peopleCapacity(for layout: WidgetLayout) -> Int {
    switch layout {
    case .small, .circular, .rectangular, .inline: 1
    case .medium: 4
    case .large, .extraLarge: 8
    }
  }
}
