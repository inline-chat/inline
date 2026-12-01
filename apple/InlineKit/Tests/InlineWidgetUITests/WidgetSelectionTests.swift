import Foundation
import InlineSharedSnapshot
@testable import InlineWidgetUI
import Testing

struct WidgetSelectionTests {
  let now = Date(timeIntervalSince1970: 1_800_000_000)

  @Test func recentKeepsActivityOrderAndDoesNotHoistPinned() {
    let snapshot = WidgetChatsSnapshot.sample(now: now)
    let rows = WidgetSelection.chats(in: snapshot, filter: .recent, limit: 3)
    #expect(rows.map(\.id) == [1, 2, 3])
  }

  @Test func unreadListsOnlyUnread() {
    let rows = WidgetSelection.chats(in: .sample(now: now), filter: .unread, limit: 6)
    #expect(rows.map(\.id) == [1, 2])
  }

  @Test func pinnedFollowsPinnedRank() {
    let rows = WidgetSelection.chats(in: .sample(now: now), filter: .pinned, limit: 6)
    #expect(rows.map(\.id) == [4, 6])
  }

  @Test func spaceAndDirectMessagesFilter() {
    let snapshot = WidgetChatsSnapshot.sample(now: now)
    #expect(WidgetSelection.chats(in: snapshot, filter: .space(id: 2, name: "Engineering"), limit: 6).map(\.id) == [3, 4, 6])
    #expect(WidgetSelection.chats(in: snapshot, filter: .directMessages, limit: 6).map(\.id) == [2, 5, 7])
    #expect(WidgetSelection.unreadCount(in: snapshot, filter: .space(id: 1, name: "Design")) == 1)
  }

  @Test func peopleDefaultToSnapshotOrderAndKeepChosenOrder() {
    let snapshot = WidgetChatsSnapshot.sample(now: now)
    #expect(WidgetSelection.people(in: snapshot, chosen: [], limit: 2).map(\.userID) == [31, 32])
    #expect(WidgetSelection.people(in: snapshot, chosen: [25, 99, 31], limit: 4).map(\.userID) == [25, 31])
  }
}

struct WidgetSnapshotPatchTests {
  let now = Date(timeIntervalSince1970: 1_800_000_000)

  private func message(chatID: Int64, messageID: Int64, isThread: Bool = true) -> WidgetIncomingMessage {
    WidgetIncomingMessage(
      chatID: chatID, messageID: messageID, isThread: isThread, senderID: 22, senderName: "Alex",
      chatTitle: "Release 2.4", text: "Line one\nline two", threadEmoji: nil,
      date: now.addingTimeInterval(60), deepLink: "inline://chat/\(chatID)"
    )
  }

  @Test func incomingMessageMovesChatToTopAndCountsUnread() {
    var snapshot = WidgetChatsSnapshot.sample(now: now)
    let changed1 = snapshot.applyIncomingMessage(message(chatID: 104, messageID: 20))
    #expect(changed1)
    let chat = snapshot.chats[0]
    #expect(chat.id == 4)
    #expect(chat.preview == "Line one line two")
    #expect(chat.senderName == "Alex")
    #expect(chat.unreadCount == 1)
    #expect(chat.isUnread)
    #expect(chat.isPinned)
    #expect(snapshot.unreadChatCount == 3)
    #expect(snapshot.chats.count == WidgetChatsSnapshot.sample(now: now).chats.count)
  }

  @Test func repeatedOrOlderMessageIsIgnored() {
    var snapshot = WidgetChatsSnapshot.sample(now: now)
    let changed2 = snapshot.applyIncomingMessage(message(chatID: 101, messageID: 20))
    #expect(changed2)
    let changed3 = snapshot.applyIncomingMessage(message(chatID: 101, messageID: 20))
    #expect(!changed3)
    #expect(snapshot.chats[0].unreadCount == 4)
    #expect(snapshot.unreadChatCount == 2)
  }

  @Test func unknownChatIsAddedFromTheNotification() {
    var snapshot = WidgetChatsSnapshot.sample(now: now)
    let changed4 = snapshot.applyIncomingMessage(message(chatID: 999, messageID: 1, isThread: false))
    #expect(changed4)
    let chat = snapshot.chats[0]
    #expect(chat.chatID == 999)
    #expect(chat.kind == .user)
    #expect(chat.peerUserID == 22)
    #expect(chat.senderName == nil)
    #expect(snapshot.unreadChatCount == 3)
  }

  @Test func readFromAnotherDeviceClearsUnreadOnlyWhenItCoversTheLastMessage() {
    var snapshot = WidgetChatsSnapshot.sample(now: now)
    let changed5 = snapshot.applyRead(chatID: 101, upToMessageID: 9)
    #expect(!changed5)
    let changed6 = snapshot.applyRead(chatID: 101, upToMessageID: 10)
    #expect(changed6)
    #expect(snapshot.chat(id: 1)?.isUnread == false)
    #expect(snapshot.chat(id: 1)?.unreadCount == 0)
    #expect(snapshot.unreadChatCount == 1)
    let changed7 = snapshot.applyRead(chatID: 101, upToMessageID: 10)
    #expect(!changed7)
  }

  @Test func threadIdentifierParsing() {
    #expect(WidgetIncomingMessage.chatID(fromThreadIdentifier: "chat_42") == 42)
    #expect(WidgetIncomingMessage.chatID(fromThreadIdentifier: "invite_42") == nil)
    #expect(WidgetIncomingMessage.chatID(fromThreadIdentifier: nil) == nil)
  }
}
