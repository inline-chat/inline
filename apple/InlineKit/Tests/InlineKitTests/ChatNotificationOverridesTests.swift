import Foundation
import GRDB
import Testing

@testable import InlineKit

@Suite("Chats with their own notification setting")
struct ChatNotificationOverridesTests {
  private func chat(_ id: Int64, _ selection: DialogNotificationSettingSelection) -> ChatNotificationOverride {
    ChatNotificationOverride(peer: .thread(id: id), title: "\(id)", selection: selection, user: nil, chat: nil)
  }

  @Test("only what differs from the default shows")
  func differsFromDefault() {
    let chats = [chat(1, .all), chat(2, .mentions), chat(3, .none), chat(4, .all)]
    func shown(_ mode: NotificationMode) -> [DialogNotificationSettingSelection] {
      ChatNotificationOverrideGroup.groups(chats, defaultMode: mode).map(\.selection)
    }
    #expect(shown(.all) == [.mentions, .none])
    #expect(shown(.mentions) == [.all, .none])
    #expect(shown(.onlyMentions) == [.all, .mentions, .none])
    #expect(shown(.none) == [.all, .mentions])
    #expect(ChatNotificationOverrideGroup.groups(chats, defaultMode: .none).first?.chats.map(\.title) == ["1", "4"])
  }

  @Test("reads people and threads by name, and skips chats that follow the default")
  func fetch() throws {
    let database = AppDatabase.empty()
    let chats = try database.dbWriter.write { db -> [ChatNotificationOverride] in
      try User(id: 7, email: nil, firstName: "Sam").insert(db)
      try Chat(id: 70, date: Date(), type: .privateChat, title: nil, spaceId: nil, peerUserId: 7).insert(db)
      try Chat(id: 900, date: Date(), type: .thread, title: "Launch week", spaceId: nil).insert(db)
      try Chat(id: 901, date: Date(), type: .thread, title: "Default", spaceId: nil).insert(db)
      for (peer, chatID, selection) in [
        (Peer.user(id: 7), Int64(70), DialogNotificationSettingSelection.none),
        (.thread(id: 900), 900, .all),
        (.thread(id: 901), 901, .global),
      ] {
        var dialog = Dialog(optimisticForUserId: 7)
        if let threadID = peer.asThreadId() {
          let thread = try Chat.fetchOne(db, id: threadID)
          dialog = try Dialog(optimisticForChat: #require(thread))
        }
        dialog.chatId = chatID
        dialog.notificationSettings = selection.protocolSettings
        try dialog.save(db)
      }
      return try ChatNotificationOverridesModel.fetch(db)
    }
    #expect(chats.map(\.title) == ["Launch week", "Sam"])
    #expect(chats.map(\.selection) == [.all, .none])
    #expect(chats.last?.user?.user.id == 7)
  }
}
