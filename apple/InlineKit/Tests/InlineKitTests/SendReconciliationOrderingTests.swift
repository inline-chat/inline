import Foundation
import GRDB
@testable import InlineKit
import InlineProtocol
import Testing

/// An optimistic send (`-r`, randomId r) and its server copy (`X`) must end as one sent row,
/// whatever order the server copy and `UpdateMessageId(r -> X)` reach the database in.
@Suite("Send reconciliation across update orderings")
struct SendReconciliationOrderingTests {
  static let chatId: Int64 = 7
  static let me: Int64 = 1
  static let randomId: Int64 = 777
  static let serverId: Int64 = 42
  static let text = "yes you can point your agent at our cli to export"

  enum ServerCopy: String, CaseIterable, CustomTestStringConvertible {
    case realtime, catchup, historyPage
    var testDescription: String { rawValue }
  }

  enum Ordering: String, CaseIterable, CustomTestStringConvertible {
    /// Normal: the send's response applies before any other copy.
    case ackThenCopy
    /// Reconnect: catch-up or a history page stores the copy, then the replayed send's dedupe ACK lands.
    case copyThenAck
    /// Both, and the ACK is replayed again.
    case copyThenAckTwice
    var testDescription: String { rawValue }
  }

  @Test("one sent row, consistent search index", arguments: Ordering.allCases, ServerCopy.allCases)
  func converges(ordering: Ordering, copy: ServerCopy) async throws {
    let queue = try Self.makeDatabase()
    try await queue.write { db in
      try Self.seed(db)
      try Self.optimistic(db)
      switch ordering {
        case .ackThenCopy:
          try Self.ack(db)
          try Self.storeServerCopy(db, via: copy)
        case .copyThenAck:
          try Self.storeServerCopy(db, via: copy)
          try Self.ack(db)
        case .copyThenAckTwice:
          try Self.storeServerCopy(db, via: copy)
          try Self.ack(db)
          try Self.ack(db)
      }
      try Self.expectConverged(db)
    }
  }

  @Test("an ACK for a send this device does not hold is a no-op")
  func foreignAck() async throws {
    let queue = try Self.makeDatabase()
    try await queue.write { db in
      try Self.seed(db)
      try Self.storeServerCopy(db, via: .realtime)
      try Self.ack(db)
      let rows = try Message.filter(Message.Columns.chatId == Self.chatId).fetchAll(db)
      #expect(rows.map(\.messageId) == [Self.serverId])
      try Self.expectSearchIndexConsistent(db)
    }
  }

  @Test("a newer pending send stays the chat's last message")
  func newerPendingStaysLast() async throws {
    let queue = try Self.makeDatabase()
    try await queue.write { db in
      try Self.seed(db)
      try Self.optimistic(db)
      var newer = Message(
        messageId: -888, randomId: 888, fromId: Self.me, date: Date(timeIntervalSince1970: 200), text: "newer",
        peerUserId: nil, peerThreadId: Self.chatId, chatId: Self.chatId, out: true, status: .sending
      )
      try newer.save(db)
      try Chat.updateLastMsgId(db, chatId: Self.chatId, lastMsgId: -888, date: newer.date)
      try Self.storeServerCopy(db, via: .historyPage)
      try Self.ack(db)
      let ids = try Message.filter(Message.Columns.chatId == Self.chatId).order(Message.Columns.messageId)
        .fetchAll(db).map(\.messageId)
      #expect(ids == [-888, Self.serverId])
      #expect(try Chat.fetchOne(db, id: Self.chatId)?.lastMsgId == -888)
    }
  }

  // MARK: - Fixture

  static func makeDatabase() throws -> DatabaseQueue {
    let queue = try DatabaseQueue(configuration: AppDatabase.makeConfiguration(passphrase: "123"))
    _ = try AppDatabase(queue)
    return queue
  }

  static func seed(_ db: Database) throws {
    try User(id: me, email: nil, firstName: "Mo").insert(db)
    try Chat(id: chatId, date: Date(timeIntervalSince1970: 1), type: .thread, title: "Thread", spaceId: nil).insert(db)
  }

  /// What `SendMessageTransaction.optimistic()` writes.
  static func optimistic(_ db: Database) throws {
    var message = Message(
      messageId: -randomId, randomId: randomId, fromId: me, date: Date(timeIntervalSince1970: 100),
      text: text, peerUserId: nil, peerThreadId: chatId, chatId: chatId, out: true, status: .sending
    )
    try message.save(db)
    try Chat.updateLastMsgId(db, chatId: chatId, lastMsgId: -randomId, date: message.date)
  }

  static func ack(_ db: Database) throws {
    try InlineProtocol.UpdateMessageId.with {
      $0.randomID = randomId
      $0.messageID = serverId
    }.apply(db, currentUserId: me)
  }

  static func protocolCopy() -> InlineProtocol.Message {
    .with {
      $0.id = serverId
      $0.chatID = chatId
      $0.fromID = me
      $0.peerID = .with { $0.chat.chatID = chatId }
      $0.date = 101
      $0.out = true
      $0.message = text
    }
  }

  static func storeServerCopy(_ db: Database, via copy: ServerCopy) throws {
    let update = InlineProtocol.UpdateNewMessage.with { $0.message = protocolCopy() }
    switch copy {
      case .realtime:
        try update.apply(db, publishChanges: false, suppressNotifications: true, materializeMissingReferences: true)
      case .catchup:
        try update.apply(
          db, publishChanges: false, suppressNotifications: true,
          materializeMissingReferences: true, incrementUnreadCount: false
        )
      case .historyPage:
        try HistoryPageReducer.save([protocolCopy()], db: db)
    }
  }

  // MARK: - Invariants

  static func expectConverged(_ db: Database, sourceLocation: SourceLocation = #_sourceLocation) throws {
    let rows = try Message.filter(Message.Columns.chatId == chatId).order(Message.Columns.messageId).fetchAll(db)
    #expect(rows.map(\.messageId) == [serverId], "rows: \(rows.map { ($0.messageId, $0.status as Any) })", sourceLocation: sourceLocation)
    #expect(rows.first?.status == .sent, sourceLocation: sourceLocation)
    #expect(rows.first?.text == text, sourceLocation: sourceLocation)
    let lastMsgId = try Int64.fetchOne(db, sql: "SELECT lastMsgId FROM chat WHERE id = ?", arguments: [chatId])
    #expect(lastMsgId == serverId, sourceLocation: sourceLocation)
    try expectSearchIndexConsistent(db, sourceLocation: sourceLocation)
  }

  static func expectSearchIndexConsistent(_ db: Database, sourceLocation: SourceLocation = #_sourceLocation) throws {
    #expect(throws: Never.self, "fts integrity-check", sourceLocation: sourceLocation) {
      try db.execute(sql: "INSERT INTO messageTextFts(messageTextFts) VALUES('integrity-check')")
    }
    let hits = try Int64.fetchAll(db, sql: "SELECT rowid FROM messageTextFts WHERE messageTextFts MATCH 'export'")
    let live = try Int64.fetchAll(db, sql: "SELECT globalId FROM message WHERE chatId = ?", arguments: [chatId])
    #expect(Set(hits) == Set(live), "search hits \(hits) vs rows \(live)", sourceLocation: sourceLocation)
  }
}
