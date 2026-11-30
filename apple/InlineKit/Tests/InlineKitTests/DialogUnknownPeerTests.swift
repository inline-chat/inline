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
}
