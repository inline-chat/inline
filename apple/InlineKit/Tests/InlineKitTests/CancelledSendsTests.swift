import Foundation
import GRDB
import InlineProtocol
import Testing
@testable import InlineKit

@Suite("Cancelled sends")
struct CancelledSendsTests {
  @Test("A cancelled send lands in the chat it was cancelled in, and is deleted once")
  func landsAndIsDeleted() async throws {
    let suite = "CancelledSendsTests.\(UUID().uuidString)"
    let defaults = try #require(UserDefaults(suiteName: suite))
    defer { defaults.removePersistentDomain(forName: suite) }
    let sends = CancelledSends(defaults: defaults)
    sends.record(randomId: 7, chatId: 3, peerId: .thread(id: 3))

    #expect(sends.land(randomId: 8, messageId: 100) == nil)
    #expect(sends.land(randomId: 7, messageId: 100)?.chatId == 3)
    #expect(sends.isLanded(chatId: 3, messageId: 100))
    #expect(!sends.isLanded(chatId: 4, messageId: 100))

    // What stored it can be rolled back, and the delete can fail or the app quit.
    await #expect(throws: CancellationError.self) {
      try await sends.delete(randomId: 7) { throw CancellationError() }
    }
    #expect(sends.land(randomId: 7, messageId: 100)?.chatId == 3)
    var deletes = 0
    try await sends.delete(randomId: 7) {
      deletes += 1
      // The server says so again meanwhile.
      try await sends.delete(randomId: 7) { deletes += 1 }
    }
    try await sends.delete(randomId: 7) { deletes += 1 }
    #expect(deletes == 1)
    #expect(sends.land(randomId: 7, messageId: 100) == nil)
    #expect(sends.isLanded(chatId: 3, messageId: 100))

    // Sent again by the user.
    sends.record(randomId: 9, chatId: 3, peerId: .thread(id: 3))
    sends.forget(randomId: 9)
    #expect(sends.land(randomId: 9, messageId: 101) == nil)
  }

  @Test("A cancelled send is still known after the app was quit, until it is deleted")
  func survivesQuitting() async throws {
    let suite = "CancelledSendsTests.\(UUID().uuidString)"
    let defaults = try #require(UserDefaults(suiteName: suite))
    defer { defaults.removePersistentDomain(forName: suite) }
    CancelledSends(defaults: defaults).record(randomId: 7, chatId: 3, peerId: .user(id: 5))

    #expect(CancelledSends(defaults: defaults).land(randomId: 7, messageId: 100)?.chatId == 3)
    let sends = CancelledSends(defaults: defaults)
    #expect(sends.land(randomId: 7, messageId: 100)?.peerId == .user(id: 5))
    try await sends.delete(randomId: 7) {}
    #expect(CancelledSends(defaults: defaults).land(randomId: 7, messageId: 100) == nil)
  }

  @Test("A send cancelled after dispatch doesn't come back when the server confirms it")
  @MainActor
  func confirmedCancelledSendStaysGone() async throws {
    let queue = try DatabaseQueue(configuration: AppDatabase.makeConfiguration(passphrase: "123"))
    let database = try AppDatabase(queue)
    let randomID = Int64.random(in: 1_000_000 ... Int64.max)
    let messageID = Int64.random(in: 1_000 ... 1_000_000)
    try await database.dbWriter.write { db in
      try User(id: 1, email: nil, firstName: "Sender").insert(db)
      try Chat(id: 1, date: Date(timeIntervalSince1970: 1), type: .thread, title: "Chat", spaceId: nil).insert(db)
      var pending = Message(messageId: -5, randomId: randomID, fromId: 1, date: Date(timeIntervalSince1970: 1_000),
                            text: nil, peerUserId: nil, peerThreadId: 1, chatId: 1, out: true, status: .sending)
      try pending.saveMessage(db)
    }

    CancelledSends.shared.record(randomId: randomID, chatId: 1, peerId: .thread(id: 1))
    defer { CancelledSends.shared.forget(randomId: randomID) }

    let remaining = try await database.dbWriter.write { db in
      try InlineProtocol.UpdateMessageId.with { $0.randomID = randomID; $0.messageID = messageID }
        .apply(db, currentUserId: 1)
      try InlineProtocol.UpdateNewMessage.with {
        $0.message = .with {
          $0.id = messageID; $0.chatID = 1; $0.fromID = 1
          $0.peerID = .with { $0.chat.chatID = 1 }
          $0.date = 1_000; $0.out = true
        }
      }.apply(db, publishChanges: false, suppressNotifications: true)
      return try Message.filter(Column("chatId") == 1).fetchCount(db)
    }

    #expect(remaining == 0)
  }
}
