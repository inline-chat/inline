import Foundation
import GRDB
import Testing

@testable import InlineKit

@Suite("Stored reactions")
struct ReactionStoreTests {
  @Test("a new reaction never takes the place of one on another message")
  func reactionsKeepTheirRows() throws {
    let queue = try DatabaseQueue(configuration: AppDatabase.makeConfiguration(passphrase: "123"))
    _ = try AppDatabase(queue)
    try queue.write { db in
      try User(id: 1, email: "me@example.com", firstName: "Me").insert(db)
      try Chat(id: 7, date: .now, type: .thread, title: "Chat", spaceId: nil).insert(db)
      // As many as someone makes in a few months.
      for id in Int64(1) ... 1000 {
        var message = Message(
          messageId: id, fromId: 1, date: .now, text: "Hi", peerUserId: nil, peerThreadId: 7, chatId: 7
        )
        try message.saveMessage(db)
        let reaction = Reaction(messageId: id, userId: 1, emoji: "👍", date: .now, chatId: 7)
        #expect(try Reaction.save(db, reaction: reaction))
        #expect(try !Reaction.save(db, reaction: reaction), "it is there already")
      }
      #expect(try Reaction.fetchCount(db) == 1000)
    }
  }
}
