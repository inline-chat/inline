import Foundation
import InlineSharedSnapshot

public extension WidgetChatsSnapshot {
  /// Shown in the widget gallery before the app has written real chats, and in render tests.
  static func sample(now: Date = Date()) -> WidgetChatsSnapshot {
    WidgetChatsSnapshot(
      chats: [
        WidgetChat(
          id: 1, chatID: 101, kind: .thread, title: String(localized: "Sidebar redesign"), spaceID: 1, spaceName: "Design",
          preview: "New mockups are up, take a look", senderName: "Sara",
          date: now.addingTimeInterval(-240), lastMessageID: 10, unreadCount: 3, isUnread: true,
          emoji: "🎨", initials: "SR", avatarPath: nil, deepLink: "inline://chat/101"
        ),
        WidgetChat(
          id: 2, chatID: 102, kind: .user, peerUserID: 22, title: String(localized: "Alex Kim"),
          preview: "Sounds good, shipping after lunch",
          date: now.addingTimeInterval(-1_900), lastMessageID: 11, unreadCount: 1, isUnread: true,
          emoji: nil, initials: "AK", avatarPath: nil, deepLink: "inline://user/22"
        ),
        WidgetChat(
          id: 3, chatID: 103, kind: .thread, title: String(localized: "Fix flaky upload test"), spaceID: 2, spaceName: "Engineering",
          preview: "Opened a PR with the fix, CI is green", senderName: "Atlas",
          date: now.addingTimeInterval(-3_800), lastMessageID: 12, unreadCount: 0, isUnread: false,
          emoji: "🤖", initials: "FF", avatarPath: nil, deepLink: "inline://chat/103"
        ),
        WidgetChat(
          id: 4, chatID: 104, kind: .thread, title: String(localized: "Release 2.4"), spaceID: 2, spaceName: "Engineering",
          preview: "Build 842 is on TestFlight", senderName: "You",
          date: now.addingTimeInterval(-7_400), lastMessageID: 13, unreadCount: 0, isUnread: false,
          isPinned: true, pinnedRank: 0, emoji: "🚀", initials: "R", avatarPath: nil, deepLink: "inline://chat/104"
        ),
        WidgetChat(
          id: 5, chatID: 105, kind: .user, peerUserID: 25, title: String(localized: "Jordan Lee"),
          preview: "Can you review the onboarding copy?", isDraft: false,
          date: now.addingTimeInterval(-26 * 3_600), lastMessageID: 14, unreadCount: 0, isUnread: false,
          emoji: nil, initials: "JL", avatarPath: nil, deepLink: "inline://user/25"
        ),
        WidgetChat(
          id: 6, chatID: 106, kind: .thread, title: String(localized: "Infra"), spaceID: 2, spaceName: "Engineering",
          preview: "Moving the deploy to Thursday", isDraft: true,
          date: now.addingTimeInterval(-2 * 86_400), lastMessageID: 15, unreadCount: 0, isUnread: false,
          isPinned: true, pinnedRank: 1, emoji: "🛠️", initials: "I", avatarPath: nil, deepLink: "inline://chat/106"
        ),
        WidgetChat(
          id: 7, chatID: 107, kind: .user, peerUserID: 27, title: String(localized: "Sam Rivera"),
          preview: "See you at the offsite",
          date: now.addingTimeInterval(-4 * 86_400), lastMessageID: 16, unreadCount: 0, isUnread: false,
          emoji: nil, initials: "SR", avatarPath: nil, deepLink: "inline://user/27"
        ),
      ],
      people: [
        WidgetPerson(
          userID: 31, name: "Atlas", shortName: "Atlas", initials: "A", avatarPath: nil,
          isBot: true, isOwnBot: true, directMessageLink: "inline://user/31",
          newThreadLink: "inline://new-thread?mention=31"
        ),
        WidgetPerson(
          userID: 32, name: "Scout", shortName: "Scout", initials: "S", avatarPath: nil,
          isBot: true, isOwnBot: true, directMessageLink: "inline://user/32",
          newThreadLink: "inline://new-thread?mention=32"
        ),
        WidgetPerson(
          userID: 22, name: "Alex Kim", shortName: "Alex", initials: "AK", avatarPath: nil,
          isBot: false, isOwnBot: false, directMessageLink: "inline://user/22",
          newThreadLink: "inline://new-thread?mention=22"
        ),
        WidgetPerson(
          userID: 25, name: "Jordan Lee", shortName: "Jordan", initials: "JL", avatarPath: nil,
          isBot: false, isOwnBot: false, directMessageLink: "inline://user/25",
          newThreadLink: "inline://new-thread?mention=25"
        ),
        WidgetPerson(
          userID: 27, name: "Sam Rivera", shortName: "Sam", initials: "SR", avatarPath: nil,
          isBot: false, isOwnBot: false, directMessageLink: "inline://user/27",
          newThreadLink: "inline://new-thread?mention=27"
        ),
      ],
      spaces: [WidgetSpace(id: 1, name: "Design"), WidgetSpace(id: 2, name: "Engineering")],
      unreadChatCount: 2,
      newThreadLink: "inline://new-thread"
    )
  }
}
