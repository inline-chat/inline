import Foundation
import GRDB
import InlineProtocol
import Testing

@testable import InlineKit

@Suite("Chat last message ordering")
struct ChatOrderingTests {
  @Test("advances when there is no current last message date")
  func testAdvanceWhenNoCurrentDate() {
    let shouldAdvance = Chat.shouldAdvanceLastMessage(
      currentLastMsgId: nil,
      currentLastMsgDate: nil,
      newLastMsgId: 10,
      newDate: Date(timeIntervalSince1970: 100)
    )
    #expect(shouldAdvance)
  }

  @Test("advances when incoming date is newer")
  func testAdvanceWhenIncomingDateNewer() {
    let shouldAdvance = Chat.shouldAdvanceLastMessage(
      currentLastMsgId: 10,
      currentLastMsgDate: Date(timeIntervalSince1970: 100),
      newLastMsgId: 9,
      newDate: Date(timeIntervalSince1970: 101)
    )
    #expect(shouldAdvance)
  }

  @Test("does not advance when incoming date is older")
  func testDoNotAdvanceWhenIncomingDateOlder() {
    let shouldAdvance = Chat.shouldAdvanceLastMessage(
      currentLastMsgId: 10,
      currentLastMsgDate: Date(timeIntervalSince1970: 100),
      newLastMsgId: 99,
      newDate: Date(timeIntervalSince1970: 99)
    )
    #expect(shouldAdvance == false)
  }

  @Test("advances on same date only when incoming message id is newer")
  func testAdvanceOnSameDateWithNewerMessageId() {
    let shouldAdvance = Chat.shouldAdvanceLastMessage(
      currentLastMsgId: 10,
      currentLastMsgDate: Date(timeIntervalSince1970: 100),
      newLastMsgId: 11,
      newDate: Date(timeIntervalSince1970: 100)
    )
    #expect(shouldAdvance)
  }

  @Test("does not advance on same date when incoming message id is older")
  func testDoNotAdvanceOnSameDateWithOlderMessageId() {
    let shouldAdvance = Chat.shouldAdvanceLastMessage(
      currentLastMsgId: 10,
      currentLastMsgDate: Date(timeIntervalSince1970: 100),
      newLastMsgId: 9,
      newDate: Date(timeIntervalSince1970: 100)
    )
    #expect(shouldAdvance == false)
  }

  @Test("a pending send advances over a numbered message at the same date")
  func testPendingSendAdvancesOnSameDate() {
    #expect(Chat.shouldAdvanceLastMessage(
      currentLastMsgId: 10,
      currentLastMsgDate: Date(timeIntervalSince1970: 100),
      newLastMsgId: -4_000,
      newDate: Date(timeIntervalSince1970: 100)
    ))
    #expect(Chat.shouldAdvanceLastMessage(
      currentLastMsgId: -4_000,
      currentLastMsgDate: Date(timeIntervalSince1970: 100),
      newLastMsgId: 11,
      newDate: Date(timeIntervalSince1970: 100)
    ) == false)
  }

  @Test("a confirmed send yields to a newer message that arrived at its date")
  @MainActor
  func testAckedSendYieldsToHigherIdAtSameDate() async throws {
    let queue = try DatabaseQueue(configuration: AppDatabase.makeConfiguration(passphrase: "123"))
    let database = try AppDatabase(queue)
    let date = Date(timeIntervalSince1970: 1_000)
    let randomID = Int64.random(in: 1_000_000 ... Int64.max)
    let lastMsgId = try await database.dbWriter.write { db -> Int64? in
      try User(id: 1, email: nil, firstName: "Me").insert(db)
      try User(id: 2, email: nil, firstName: "Them").insert(db)
      try Chat(id: 1, date: Date(timeIntervalSince1970: 1), type: .thread, title: "Chat", spaceId: nil).insert(db)
      var pending = Message(messageId: -5, randomId: randomID, fromId: 1, date: date,
                            text: "mine", peerUserId: nil, peerThreadId: 1, chatId: 1, out: true, status: .sending)
      try pending.saveMessage(db)
      try Chat.updateLastMsgId(db, chatId: 1, lastMsgId: -5, date: date)
      var incoming = Message(messageId: 102, randomId: nil, fromId: 2, date: date,
                             text: "theirs", peerUserId: nil, peerThreadId: 1, chatId: 1, out: false, status: nil)
      try incoming.saveMessage(db)
      try Chat.updateLastMsgId(db, chatId: 1, lastMsgId: 102, date: date)
      try InlineProtocol.UpdateMessageId.with { $0.randomID = randomID; $0.messageID = 101 }
        .apply(db, currentUserId: 1)
      return try Int64.fetchOne(db, sql: "SELECT lastMsgId FROM chat WHERE id = 1")
    }
    #expect(lastMsgId == 102)
  }

  @Test("a deleted last message yields to the latest of two pending sends at one date")
  @MainActor
  func testDeleteSurvivorKeepsPendingInsertionOrder() async throws {
    let queue = try DatabaseQueue(configuration: AppDatabase.makeConfiguration(passphrase: "123"))
    let database = try AppDatabase(queue)
    let date = Date(timeIntervalSince1970: 1_000)
    let lastMsgId = try await database.dbWriter.write { db -> Int64? in
      try User(id: 1, email: nil, firstName: "Me").insert(db)
      try User(id: 2, email: nil, firstName: "Them").insert(db)
      try Chat(id: 1, date: Date(timeIntervalSince1970: 1), type: .thread, title: "Chat", spaceId: nil).insert(db)
      // Two sends from a clock behind the chat share a date; their random temporary ids say
      // nothing about which came first (here the later one has the lower id).
      for (messageId, text) in [(Int64(-5), "first"), (-900, "second")] {
        var pending = Message(messageId: messageId, randomId: Int64.random(in: 1 ... Int64.max), fromId: 1,
                              date: date, text: text, peerUserId: nil, peerThreadId: 1, chatId: 1, out: true,
                              status: .sending)
        try pending.saveMessage(db)
        try Chat.updateLastMsgId(db, chatId: 1, lastMsgId: messageId, date: date)
      }
      var later = Message(messageId: 11, randomId: nil, fromId: 2, date: date.addingTimeInterval(1),
                          text: "theirs", peerUserId: nil, peerThreadId: 1, chatId: 1, out: false, status: nil)
      try later.saveMessage(db)
      try Chat.updateLastMsgId(db, chatId: 1, lastMsgId: 11, date: later.date)
      try Message.deleteMessages(db, messageIds: [11], chatId: 1)
      return try Int64.fetchOne(db, sql: "SELECT lastMsgId FROM chat WHERE id = 1")
    }
    #expect(lastMsgId == -900)
  }
}
