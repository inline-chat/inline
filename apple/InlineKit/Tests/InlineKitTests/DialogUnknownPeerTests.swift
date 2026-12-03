import Foundation
import GRDB
import InlineProtocol
import Testing

@testable import InlineKit

@Suite("Dialogs with a peer kind this version doesn't know")
struct DialogUnknownPeerTests {
  @Test("saving one throws instead of crashing, and stores nothing")
  func unknownPeerThrows() throws {
    let queue = try DatabaseQueue(configuration: AppDatabase.makeConfiguration(passphrase: "123"))
    _ = try AppDatabase(queue)
    let unknown = InlineProtocol.Dialog.with { $0.unreadCount = 3 }
    #expect(!unknown.hasKnownPeer)

    let stored = try queue.write { db -> Int in
      #expect(throws: DialogSaveError.self) { try unknown.saveFull(db) }
      return try Dialog.fetchCount(db)
    }
    #expect(stored == 0)

    let known = InlineProtocol.Dialog.with {
      $0.peer = .with { $0.type = .user(.with { $0.userID = 42 }) }
    }
    #expect(known.hasKnownPeer)
  }

  enum FolderChange: CaseIterable {
    case folder, deletedFolder, membershipOnly
  }

  @Test(
    "a live folder update skips an unknown dialog and still applies its siblings",
    arguments: FolderChange.allCases
  )
  func liveFolderUpdateSkipsUnknownPeer(change: FolderChange) throws {
    let queue = try DatabaseQueue(configuration: AppDatabase.makeConfiguration(passphrase: "123"))
    _ = try AppDatabase(queue)

    try queue.write { db in
      try DialogFolder(id: 7, title: nil, order: "a").insert(db)
      try InlineKit.Chat(id: 10, date: Date(), type: .thread, title: "Test", spaceId: nil).insert(db)

      var update = InlineProtocol.UpdateDialogFolder()
      switch change {
        case .folder: update.folder = .with { $0.id = 7; $0.order = "a" }
        case .deletedFolder: update.deletedFolderID = 7
        case .membershipOnly: break
      }
      let known = InlineProtocol.Dialog.with {
        $0.peer = .with { $0.chat.chatID = 10 }
        $0.open = true
        $0.order = "b"
      }
      update.dialogs = [InlineProtocol.Dialog.with { $0.unreadCount = 3 }, known]

      try update.apply(db)

      #expect(try Dialog.fetchCount(db) == 1)
      #expect(try Dialog.fetchOne(db, key: 10)?.order == "b")
      let folderKept = try DialogFolder.fetchOne(db, key: 7) != nil
      #expect(folderKept == (change != .deletedFolder))
    }
  }
}
