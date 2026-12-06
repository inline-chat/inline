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

struct WidgetChatKeyTests {
  let now = Date(timeIntervalSince1970: 1_800_000_000)

  @Test func notificationAddedChatHasTheKeyTheAppWrites() {
    var snapshot = WidgetChatsSnapshot.sample(now: now)
    snapshot.chats.removeAll { $0.peerUserID == 22 }
    snapshot.applyIncomingMessage(WidgetIncomingMessage(
      chatID: 102, messageID: 30, isThread: false, senderID: 22, senderName: "Alex",
      chatTitle: "Alex Kim", text: "hey", threadEmoji: nil, date: now, deepLink: nil
    ))
    // The app writes this direct message with its dialog ID (22); the notification with -102.
    #expect(snapshot.chats[0].id == -102)
    #expect(snapshot.chats[0].key == WidgetChatsSnapshot.sample(now: now).chat(id: 2)?.key)
    #expect(snapshot.chat(key: "user:22")?.preview == "hey")
    #expect(snapshot.chat(key: "chat:101")?.title == "Sidebar redesign")
  }

  @Test func directMessageWithoutChatIDIsMatchedByPerson() {
    var snapshot = WidgetChatsSnapshot.sample(now: now)
    let index = snapshot.chats.firstIndex { $0.peerUserID == 25 }!
    snapshot.chats[index].chatID = nil
    let count = snapshot.chats.count
    snapshot.applyIncomingMessage(WidgetIncomingMessage(
      chatID: 105, messageID: 30, isThread: false, senderID: 25, senderName: "Jordan",
      chatTitle: "Jordan Lee", text: "ping", threadEmoji: nil, date: now, deepLink: nil
    ))
    #expect(snapshot.chats.count == count)
    #expect(snapshot.chats[0].id == 5)
    #expect(snapshot.chats[0].chatID == 105)
  }

  @Test func newChatsFromNotificationsDropNothing() {
    var snapshot = WidgetChatsSnapshot.sample(now: now)
    let filler = snapshot.chats[2]
    while snapshot.chats.count < WidgetChatsSnapshot.maximumChatCount {
      var chat = filler
      chat.id = Int64(1000 + snapshot.chats.count)
      chat.chatID = chat.id
      snapshot.chats.insert(chat, at: 0)
    }
    snapshot.applyIncomingMessage(WidgetIncomingMessage(
      chatID: 5000, messageID: 1, isThread: true, senderID: 22, senderName: "Alex",
      chatTitle: "New", text: "hi", threadEmoji: nil, date: now, deepLink: nil
    ))
    #expect(snapshot.chats.count == WidgetChatsSnapshot.maximumChatCount + 1)
    #expect(snapshot.chat(key: "user:27") != nil)
    #expect(snapshot.chat(key: "chat:106")?.isPinned == true)
  }
}

struct WidgetRetentionTests {
  private func candidate(
    _ index: Int,
    spaceID: Int64? = 1,
    isDirectMessage: Bool = false,
    isPinned: Bool = false,
    isUnread: Bool = false
  ) -> WidgetSnapshotRetention.Candidate {
    .init(key: "chat:\(index)", spaceID: spaceID, isDirectMessage: isDirectMessage, isPinned: isPinned, isUnread: isUnread)
  }

  @Test func keepsRecentPinnedPickedUnreadAndEachListsFirstRows() {
    var candidates = (0 ..< 60).map { candidate($0) }
    candidates[45] = candidate(45, isPinned: true)
    candidates[46] = candidate(46)
    candidates[47] = candidate(47, isUnread: true)
    candidates[48] = candidate(48, spaceID: 9)
    candidates[49] = candidate(49, spaceID: nil, isDirectMessage: true)
    let kept = WidgetSnapshotRetention.keptIndices(of: candidates, pickedChatKeys: ["chat:46"])
    #expect(kept == Array(0 ..< 40) + [45, 46, 47, 48, 49])
  }

  @Test func listsKeepOnlyTheirFirstRows() {
    let candidates = (0 ..< 60).map { candidate($0, spaceID: nil, isDirectMessage: true) }
    let kept = WidgetSnapshotRetention.keptIndices(of: candidates, pickedChatKeys: [])
    #expect(kept == Array(0 ..< 40))

    let quietSpace = (0 ..< 60).map { candidate($0, spaceID: $0 < 50 ? 1 : 2) }
    #expect(WidgetSnapshotRetention.keptIndices(of: quietSpace, pickedChatKeys: []) == Array(0 ..< 40) + Array(50 ..< 56))
  }

  @Test func picksRecordNewOnesFirstAndSkipRepeats() {
    var picks = WidgetPicks()
    let added = picks.record(chatKeys: ["chat:1"], userIDs: [7])
    let repeated = picks.record(chatKeys: ["chat:1"], userIDs: [7])
    let addedAgain = picks.record(chatKeys: ["user:2", "chat:1"], userIDs: [])
    #expect(added)
    #expect(!repeated)
    #expect(addedAgain)
    #expect(picks.chatKeys == ["user:2", "chat:1"])
    for index in 0 ..< 40 { picks.record(chatKeys: ["chat:x\(index)"], userIDs: []) }
    #expect(picks.chatKeys.count == WidgetPicks.maximumCount)
    #expect(picks.chatKeys.first == "chat:x39")
    #expect(picks.userIDs == [7])
  }
}
