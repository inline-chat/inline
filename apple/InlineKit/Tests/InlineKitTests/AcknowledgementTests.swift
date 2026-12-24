import Combine
import Foundation
import GRDB
import InlineProtocol
import Testing
@testable import InlineKit

@Suite("Per-message ACKs")
struct AcknowledgementTests {
  @Test func eachCursorIsOneMessagesStateAndOnlyANewerRevisionChangesIt() throws {
    let queue = try DatabaseQueue(configuration: AppDatabase.makeConfiguration(passphrase: "123"))
    _ = try AppDatabase(queue)
    try queue.write { db in
      try InlineKit.User(id: 1, email: nil, firstName: "Actor").insert(db)
      try InlineKit.User(id: 2, email: nil, firstName: "Other actor").insert(db)
      try InlineKit.Chat(id: 100, date: Date(), type: .thread, title: "Test", spaceId: nil).insert(db)
      for id: Int64 in [10, 12] {
        var message = InlineKit.Message(
          messageId: id, fromId: 2, date: Date(), text: "Target", peerUserId: nil, peerThreadId: 100, chatId: 100
        )
        try message.saveMessage(db)
      }
      // An update stored before per-message ACKs names its message in max_id.
      let stored = InlineProtocol.ChatAcknowledgement.with {
        $0.chatID = 100; $0.userID = 1; $0.maxID = 10; $0.revision = 1
      }
      #expect(try Acknowledgement.save(db, cursor: stored) == [10])
      #expect(try Acknowledgement.save(db, cursor: exact(12, revision: 2)) == [12])
      #expect(try Acknowledgement.save(db, cursor: stored).isEmpty)
      #expect(try Acknowledgement.save(db, cursor: exact(12, revision: 3, cleared: true)) == [12])
      // A replay of the earlier set cannot bring an undone ACK back.
      #expect(try Acknowledgement.save(db, cursor: exact(12, revision: 2)).isEmpty)
      #expect(try Acknowledgement.save(db, cursor: exact(12, actor: 2, revision: 4)) == [12])

      let rows = try FullMessage.queryRequest(currentUserId: 1)
        .filter(InlineKit.Message.Columns.chatId == 100).fetchAll(db)
      let ten = try #require(rows.first { $0.message.messageId == 10 })
      let twelve = try #require(rows.first { $0.message.messageId == 12 })
      #expect(ten.acknowledgementActors.map(\.acknowledgement.userId) == [1])
      #expect(twelve.acknowledgementActors.map(\.acknowledgement.userId) == [2])
      #expect(twelve.acknowledgementAction(currentUserId: 1) == AcknowledgementAction(clear: false, expectedRevision: 3))
      #expect(twelve.acknowledgementAttributionLabel == "Ack by Other actor")

      try InlineKit.Message.filter(InlineKit.Message.Columns.chatId == 100)
        .filter(InlineKit.Message.Columns.messageId == 12).deleteAll(db)
      #expect(try Acknowledgement.fetchAll(db).map(\.maxId) == [10])
    }
  }

  @Test func missingChatRejectsCursorInsteadOfAdvancingSyncState() throws {
    let queue = try DatabaseQueue(configuration: AppDatabase.makeConfiguration(passphrase: "123"))
    _ = try AppDatabase(queue)
    try queue.write { db in
      let cursor = InlineProtocol.ChatAcknowledgement.with {
        $0.chatID = 100
        $0.userID = 1
        $0.maxID = 10
        $0.revision = 1
      }
      #expect(throws: AcknowledgementPersistenceError.missingChat(100)) {
        try Acknowledgement.save(db, cursor: cursor)
      }
    }
  }

  @Test func chatOpenPersistsActiveAndClearedCursorSnapshots() throws {
    let queue = try DatabaseQueue(configuration: AppDatabase.makeConfiguration(passphrase: "123"))
    _ = try AppDatabase(queue)

    try queue.write { db in
      var chat = InlineProtocol.Chat()
      chat.id = 100
      chat.date = 1
      chat.title = "Test"
      chat.peerID = .with { $0.chat.chatID = 100 }
      chat.acknowledgements.cursors = [
        .with {
          $0.chatID = 100
          $0.userID = 1
          $0.maxID = 10
          $0.revision = 7
          $0.user = .with {
            $0.id = 1
            $0.firstName = "Actor"
          }
        },
        .with {
          $0.chatID = 100
          $0.userID = 2
          $0.maxID = 12
          $0.revision = 8
          $0.cleared = true
        },
      ]

      var dialog = InlineProtocol.Dialog()
      dialog.peer = chat.peerID
      dialog.chatID = chat.id

      var update = InlineProtocol.UpdateChatOpen()
      update.chat = chat
      update.dialog = dialog
      try update.apply(db)

      let active = try #require(try Acknowledgement
        .filter(Acknowledgement.Columns.chatId == 100 && Acknowledgement.Columns.userId == 1)
        .fetchOne(db))
      #expect(active.maxId == 10)
      #expect(active.revision == 7)
      #expect(!active.cleared)
      #expect(try User.fetchOne(db, id: 1)?.firstName == "Actor")

      let cleared = try #require(try Acknowledgement
        .filter(Acknowledgement.Columns.chatId == 100 && Acknowledgement.Columns.userId == 2)
        .fetchOne(db))
      #expect(cleared.maxId == 12)
      #expect(cleared.revision == 8)
      #expect(cleared.cleared)
    }
  }

  @Test func upgradePreservesActiveAndClearedMarkersAndAllowsAnotherMessage() throws {
    var migrator = AppDatabase.empty().migrator
    migrator.eraseDatabaseOnSchemaChange = false
    let queue = try DatabaseQueue()
    try migrator.migrate(queue, upTo: "media playback positions")
    try queue.write { db in
      try db.execute(sql: """
        INSERT INTO chat (id, date, type) VALUES (100, '2026-10-08 00:00:00', 'thread');
        INSERT INTO message (chatId, messageId, peerThreadId, date, text)
        VALUES (100, 10, 100, '2026-10-08 00:00:00', 'Cached'),
               (100, 12, 100, '2026-10-08 00:00:00', 'Target');
        INSERT INTO sync_bucket_state (bucketType, entityId, seq, date) VALUES (1, -100, 6, 1);
        INSERT INTO acknowledgement (chatId, userId, maxId, revision, cleared)
        VALUES (100, 1, 10, 4, 0), (100, 2, 12, 5, 1);
        """)
    }
    try migrator.migrate(queue)
    try queue.write { db in
      let migrated = try Acknowledgement.order(Acknowledgement.Columns.userId).fetchAll(db)
      #expect(migrated == [
        Acknowledgement(chatId: 100, userId: 1, maxId: 10, revision: 4),
        Acknowledgement(chatId: 100, userId: 2, maxId: 12, revision: 5, cleared: true),
      ])
      #expect(try Acknowledgement.save(db, cursor: exact(12, revision: 6)) == [12])
      #expect(try Acknowledgement.fetchCount(db) == 3)
      try db.execute(sql: "DELETE FROM chat WHERE id = 100")
      #expect(try Acknowledgement.fetchCount(db) == 0)
    }
  }

  private func exact(
    _ id: Int64, actor: Int64 = 1, revision: Int64, cleared: Bool = false
  ) -> InlineProtocol.ChatAcknowledgement {
    .with {
      $0.chatID = 100
      $0.userID = actor
      $0.maxID = id
      $0.revision = revision
      $0.cleared = cleared
      $0.messageAck = .with {
        $0.messageID = id; $0.userID = actor; $0.revision = revision; $0.cleared = cleared
      }
    }
  }

  @Test func pageLiveUndoAndReloadKeepNineOfTenAndTheOtherActor() throws {
    let queue = try DatabaseQueue(configuration: AppDatabase.makeConfiguration(passphrase: "123"))
    _ = try AppDatabase(queue)
    try queue.write { db in
      try InlineKit.Chat(id: 100, date: Date(), type: .thread, title: "Test", spaceId: nil).insert(db)
      try db.execute(sql: "INSERT INTO sync_bucket_state (bucketType, entityId, seq, date) VALUES (1, -100, 12, 1)")
      var history = GetChatHistoryTransaction(peer: .thread(id: 100))
      history.context.admissionToken = try HistoryPageAdmissionToken.capture(db, chatId: 100)
      let ids = Array(Int64(31) ... 40)
      var page = InlineProtocol.GetChatHistoryResult()
      page.seq = 10
      page.messages = ids.reversed().map { id in
        .with {
          $0.id = id
          $0.chatID = 100
          $0.peerID = .with { $0.chat.chatID = 100 }
          $0.fromID = id.isMultiple(of: 2) ? 2 : 1
          $0.date = id
          $0.message = "Target"
        }
      }
      page.messageAcks.acks = ids.map { exact($0, revision: $0 - 30).messageAck }
      page.messageAcks.users = [.with { $0.id = 1; $0.firstName = "Actor" }]
      try GetChatHistoryTransaction.apply(page, context: history.context, db: db)
      let cold = try FullMessage.queryRequest(currentUserId: 1).fetchAll(db)
      #expect(cold.count == 10)
      #expect(cold.allSatisfy { $0.acknowledgementActors.first?.userInfo?.user.firstName == "Actor" })
      #expect(cold.allSatisfy { $0.currentUserAcknowledgement?.maxId == $0.message.messageId })

      try Acknowledgement.save(db, cursor: exact(35, actor: 2, revision: 11))
      var undo = exact(40, revision: 10) // Old clients continue to see 40.
      undo.messageAck = exact(35, revision: 12, cleared: true).messageAck
      #expect(try Acknowledgement.save(db, cursors: [undo], chatId: 100) == [35])
      #expect(try Acknowledgement.save(db, cursor: exact(35, revision: 5)).isEmpty)
      try Acknowledgement.savePage(db, page: page.messageAcks, chatId: 100, messageIds: Set(ids), seq: 10)
      let rows = try MessageBundleLoader.load(db, messages: cold.map(\.message), currentUserId: 1)
      let mine = rows.filter { $0.acknowledgementAction(currentUserId: 1)?.clear == true }
      #expect(mine.map(\.message.messageId).sorted() == ids.filter { $0 != 35 })
      let target = try #require(rows.first { $0.message.messageId == 35 })
      #expect(target.acknowledgementActors.map(\.acknowledgement.userId) == [2])
      #expect(target.acknowledgementAction(currentUserId: 1)?.expectedRevision == 12)

      var lookup = GetMessagesTransaction(peer: .thread(id: 100), messageIds: [31])
      lookup.context.admissionToken = try HistoryPageAdmissionToken.capture(db, chatId: 100)
      var result = InlineProtocol.GetMessagesResult()
      result.seq = 12
      result.messages = [try #require(page.messages.last)]
      // A reply without ACK states never clears a cached ACK by omission.
      try GetMessagesTransaction.apply(result, context: lookup.context, db: db)
      #expect(try Acknowledgement.fetchCount(db) == 11)
      result.messageAcks = .init()
      try GetMessagesTransaction.apply(result, context: lookup.context, db: db)
      #expect(try Acknowledgement.fetchCount(db) == 10)
      #expect(try Acknowledgement.filter(Acknowledgement.Columns.maxId == 31).fetchCount(db) == 0)
      #expect(try Acknowledgement.filter(Acknowledgement.Columns.maxId == 35).fetchCount(db) == 2)
      try Acknowledgement.save(db, cursor: exact(55, revision: 13))
      try InlineKit.Message.deleteMessages(db, messageIds: [35, 55], chatId: 100)
      #expect(try Acknowledgement.filter([35, 55].contains(Acknowledgement.Columns.maxId)).fetchCount(db) == 0)
      #expect(try Acknowledgement.fetchCount(db) == 8)
    }
  }

  @Test func invalidPageCannotTouchOtherMessagesOrFutureRevisions() throws {
    let queue = try DatabaseQueue(configuration: AppDatabase.makeConfiguration(passphrase: "123"))
    _ = try AppDatabase(queue)
    try queue.write { db in
      try InlineKit.Chat(id: 100, date: Date(), type: .thread, title: "Test", spaceId: nil).insert(db)
      try Acknowledgement.save(db, cursor: exact(12, revision: 1))
      let valid = exact(12, revision: 2, cleared: true).messageAck
      for entries in [[valid, valid], [exact(14, revision: 2).messageAck], [exact(12, revision: 4).messageAck]] {
        let page = InlineProtocol.MessageAcks.with { $0.acks = entries }
        #expect(throws: HistoryPageAdmissionError.self) {
          try Acknowledgement.savePage(db, page: page, chatId: 100, messageIds: [12], seq: 3)
        }
      }
      let original = try #require(try Acknowledgement.fetchOne(db))
      #expect(original.revision == 1)
      #expect(!original.cleared)
    }
  }

  @Test func queuedReversalResolvesOnceAndOldJournalRetainsLegacyWireFormat() throws {
    let queue = try DatabaseQueue(configuration: AppDatabase.makeConfiguration(passphrase: "123"))
    _ = try AppDatabase(queue)
    try queue.write { db in
      try InlineKit.Chat(id: 100, date: Date(), type: .thread, title: "Test", spaceId: nil).insert(db)
      var message = FullMessage(
        senderInfo: nil,
        message: InlineKit.Message(messageId: 12, fromId: 1, date: Date(), text: "Sent",
          peerUserId: nil, peerThreadId: 100, chatId: 100),
        reactions: [], repliedToMessage: nil, attachments: []
      )
      message.applyAcknowledgement(
        FullAcknowledgement(acknowledgement: .init(chatId: 100, userId: 1, maxId: 12, revision: -1)),
        currentUserId: 1
      )
      let action = try #require(message.acknowledgementAction(currentUserId: 1))
      let undo = AcknowledgeMessagesTransaction(message: message, action: action, currentUserId: 1)
      #expect(undo.input(from: undo.context) == nil)
      let set = AcknowledgeMessagesTransaction(
        message: message, action: .init(clear: false, expectedRevision: 0), currentUserId: 1
      )
      var response = InlineProtocol.AcknowledgeMessagesResult()
      response.updates = [.with { $0.seq = 8; $0.update = .acknowledgement(exact(12, revision: 8)) }]
      let receipt = try #require(set.deferredReceipt(response, after: nil))
      #expect(!receipt.hasSeq)
      #expect(try Acknowledgement.save(db, cursor: receipt.acknowledgement) == [12])
      let current = try #require(try Acknowledgement.fetchOne(db))
      #expect(set.deferredReceipt(response, after: current) == nil)
      response.updates = [.with { $0.seq = 9; $0.update = .acknowledgement(exact(14, revision: 9)) }]
      #expect(set.deferredReceipt(response, after: nil) == nil)
      try Acknowledgement.save(db, cursor: exact(14, revision: 9))
      let prepared = try undo.resolvingReversal(db)
      let data = try JSONEncoder().encode(prepared)
      try Acknowledgement.save(db, cursor: exact(12, revision: 10, cleared: true))
      let retry = try JSONDecoder().decode(AcknowledgeMessagesTransaction.self, from: data).resolvingReversal(db)
      guard case let .acknowledgeMessages(input)? = retry.input(from: retry.context) else {
        Issue.record("Missing per-message ACK")
        return
      }
      #expect(input.hasMessageID && input.messageID == 12 && input.maxID == 0)
      #expect(input.expectedRevision == 8)
      #expect(input.clear)
      #expect(retry.context.previousAcknowledgement?.revision == 8)
      // Removing the new key exactly recreates the old Codable journal shape.
      let encoded = try JSONEncoder().encode(prepared.context)
      var values = try #require(try JSONSerialization.jsonObject(with: encoded) as? [String: Any])
      values.removeValue(forKey: "perMessage")
      let old = try JSONDecoder().decode(
        AcknowledgeMessagesTransaction.Context.self, from: JSONSerialization.data(withJSONObject: values)
      )
      guard case let .acknowledgeMessages(legacy)? = retry.input(from: old) else {
        Issue.record("Missing legacy ACK")
        return
      }
      #expect(!legacy.hasMessageID && legacy.maxID == 12 && legacy.expectedRevision == 8 && legacy.clear)
    }
  }

  @Test func actionTogglesOwnSentMessagesAndRejectsUnsentMessages() throws {
    let queue = try DatabaseQueue(configuration: AppDatabase.makeConfiguration(passphrase: "123"))
    _ = try AppDatabase(queue)
    try queue.write { db in
      try InlineKit.User(id: 1, email: nil, firstName: "Actor").insert(db)
      try InlineKit.Chat(id: 100, date: Date(), type: .thread, title: "Test", spaceId: nil).insert(db)
      var own = InlineKit.Message(
        messageId: 10,
        fromId: 1,
        date: Date(),
        text: "Own",
        peerUserId: nil,
        peerThreadId: 100,
        chatId: 100,
        out: true,
        status: .sent
      )
      try own.saveMessage(db)
      let query = FullMessage.queryRequest(currentUserId: 1)
      let fullOwn = try #require(try query.fetchOne(db))
      #expect(fullOwn.acknowledgementAction(currentUserId: 1) == AcknowledgementAction(clear: false, expectedRevision: 0))
      #expect(fullOwn.acknowledgementAction(currentUserId: nil) == nil)
      var firstFrame = fullOwn
      firstFrame.applyAcknowledgement(
        FullAcknowledgement(acknowledgement: .init(chatId: 100, userId: 1, maxId: 10, revision: -1)),
        currentUserId: 1
      )
      #expect(firstFrame.acknowledgementActors.first?.userInfo?.user.firstName == "Actor")
      firstFrame.applyAcknowledgement(
        FullAcknowledgement(acknowledgement: .init(chatId: 100, userId: 2, maxId: 10, revision: 1)),
        currentUserId: 1
      )
      #expect(firstFrame.acknowledgementActors.last?.userInfo == nil)
      try Acknowledgement.save(db, cursor: .with {
        $0.chatID = 100
        $0.userID = 1
        $0.maxID = 10
        $0.revision = 3
      })
      let acked = try #require(try query.fetchOne(db))
      #expect(acked.acknowledgementActors.map(\.acknowledgement.userId) == [1])
      #expect(acked.acknowledgementAction(currentUserId: 1) == AcknowledgementAction(clear: true, expectedRevision: 3))

      func fullMessage(_ message: InlineKit.Message) -> FullMessage {
        FullMessage(
          senderInfo: nil,
          message: message,
          reactions: [],
          repliedToMessage: nil,
          attachments: []
        )
      }

      own.status = .sending
      #expect(fullMessage(own).acknowledgementAction(currentUserId: 1) == nil)
      own.status = .failed
      #expect(fullMessage(own).acknowledgementAction(currentUserId: 1) == nil)
      own.status = .sent
      own.messageId = -1
      #expect(fullMessage(own).acknowledgementAction(currentUserId: 1) == nil)
    }
  }

  @Test func admittedThreadHistoryHydratesCursorBeforeFirstProjection() throws {
    let queue = try DatabaseQueue(configuration: AppDatabase.makeConfiguration(passphrase: "123"))
    _ = try AppDatabase(queue)
    try queue.write { db in
      try InlineKit.Chat(id: 100, date: Date(), type: .thread, title: "Cold thread", spaceId: nil).insert(db)
      var transaction = GetChatHistoryTransaction(peer: .thread(id: 100))
      transaction.context.admissionToken = try HistoryPageAdmissionToken.capture(db, chatId: 100)
      var response = InlineProtocol.GetChatHistoryResult()
      response.seq = 0
      response.messages = [.with {
        $0.id = 10
        $0.chatID = 100
        $0.peerID = .with { $0.chat.chatID = 100 }
        $0.fromID = 2
        $0.date = 1
        $0.message = "Cold thread"
      }]
      response.acknowledgements.cursors = [.with {
        $0.chatID = 100; $0.userID = 1; $0.maxID = 10; $0.revision = 7
        $0.user = .with { $0.id = 1; $0.firstName = "Actor" }
      }]
      #expect(try InlineKit.Chat.fetchCount(db) == 1)
      try GetChatHistoryTransaction.apply(
        response,
        context: transaction.context,
        db: db
      )
      let firstFrame = try #require(try FullMessage.queryRequest(currentUserId: 1).fetchOne(db))
      #expect(firstFrame.acknowledgementActors.map(\.acknowledgement.userId) == [1])
      #expect(firstFrame.acknowledgementActors.first?.userInfo?.user.firstName == "Actor")
    }
  }

  @Test @MainActor
  func eachMessageUsesOnlyItsOwnRevisionInBothLoaders() throws {
    let queue = try DatabaseQueue(configuration: AppDatabase.makeConfiguration(passphrase: "123"))
    let database = try AppDatabase(queue)
    try queue.write { db in
      try InlineKit.User(id: 2, email: nil, firstName: "Sender").insert(db)
      try InlineKit.Chat(id: 100, date: Date(), type: .thread, title: "Test", spaceId: nil).insert(db)
      for id: Int64 in [10, 12, 14] {
        var message = InlineKit.Message(
          messageId: id, fromId: 2, date: Date(), text: "Target",
          peerUserId: nil, peerThreadId: 100, chatId: 100
        )
        try message.saveMessage(db)
      }
      try MessageHistoryCoverageStore.subtract(db, chatId: 100, lowerId: 10, upperId: 14)
      for cleared in [false, true] {
        let cursor = InlineProtocol.ChatAcknowledgement.with {
          $0.chatID = 100; $0.userID = 1; $0.maxID = 12
          $0.revision = cleared ? 2 : 1; $0.cleared = cleared
        }
        try Acknowledgement.save(db, cursor: cursor)
        let old = try #require(try FullMessage.queryRequest(currentUserId: 1)
          .filter(InlineKit.Message.Columns.messageId == 10).fetchOne(db))
        #expect(old.acknowledgementActors.isEmpty)
        #expect(old.acknowledgementAction(currentUserId: 1) == AcknowledgementAction(
          clear: false,
          expectedRevision: 0
        ))
        let target = try #require(try FullMessage.queryRequest(currentUserId: 1)
          .filter(InlineKit.Message.Columns.messageId == 12).fetchOne(db))
        #expect(target.acknowledgementAction(currentUserId: 1) == AcknowledgementAction(
          clear: !cleared,
          expectedRevision: cleared ? 2 : 1
        ))
        let later = try #require(try FullMessage.queryRequest(currentUserId: 1)
          .filter(InlineKit.Message.Columns.messageId == 14).fetchOne(db))
        #expect(later.acknowledgementAction(currentUserId: 1) == AcknowledgementAction(
          clear: false,
          expectedRevision: 0
        ))
      }
    }
    let model = MessagesProgressiveViewModel(
      peer: .thread(id: 100), database: database,
      publisher: MessagesPublisher(database: database), currentUserId: 1
    )
    let old = try #require(model.messages.first { $0.message.messageId == 10 })
    #expect(old.currentUserAcknowledgement == nil)
    #expect(old.acknowledgementAction(currentUserId: 1) == AcknowledgementAction(
      clear: false,
      expectedRevision: 0
    ))
  }

  @Test @MainActor
  func cursorPublicationUpdatesLoadedRowsWithoutAWorkingDatabase() throws {
    let queue = try DatabaseQueue(configuration: AppDatabase.makeConfiguration(passphrase: "123"))
    let database = try AppDatabase(queue)
    let publisher = MessagesPublisher(database: database)
    let peer: InlineKit.Peer = .user(id: 2)
    #if os(iOS)
    let active = publisher.activateChat(peer: peer)
    defer { publisher.deactivateChat(active) }
    #endif
    let rows = [Int64(10), 11, 12, 14].map { id in
      FullMessage(
        senderInfo: nil,
        message: InlineKit.Message(messageId: id, fromId: 2, date: Date(), text: "Target",
          peerUserId: 2, peerThreadId: nil, chatId: 100),
        reactions: [], repliedToMessage: nil, attachments: []
      )
    }
    let model = MessagesProgressiveViewModel(
      peer: peer,
      initialState: .init(messages: rows, loadedWindowMetadata: .init(messages: rows, holes: [])),
      database: database, publisher: publisher, currentUserId: 1
    )
    defer { model.dispose() }
    var updatedIDs: [[Int64]] = []
    model.observe { change in
      if case let .updated(messages, _, _) = change { updatedIDs.append(messages.map(\.message.messageId)) }
    }
    try queue.close()
    func publish(_ maxId: Int64, revision: Int64, cleared: Bool = false) {
      publisher.acknowledgementsChanged([
        FullAcknowledgement(acknowledgement: .init(
          chatId: 100, userId: 1, maxId: maxId, revision: revision, cleared: cleared
        )),
      ], peer: peer, animated: true)
    }
    publish(10, revision: 1)
    #expect(model.messages[0].acknowledgementActors.count == 1)
    publish(12, revision: 2)
    #expect(model.messages[0].acknowledgementActors.count == 1)
    #expect(model.messages[0].acknowledgementAction(currentUserId: 1)?.expectedRevision == 1)
    #expect(model.messages[1].acknowledgementAction(currentUserId: 1)?.expectedRevision == 0)
    #expect(model.messages[2].acknowledgementActors.count == 1)
    #expect(model.messages[2].acknowledgementAction(currentUserId: 1) == AcknowledgementAction(
      clear: true,
      expectedRevision: 2
    ))
    #expect(model.messages[3].acknowledgementAction(currentUserId: 1)?.expectedRevision == 0)
    #expect(updatedIDs == [[10], [12]])
    publish(12, revision: 3, cleared: true)
    publish(12, revision: 2)
    #expect(model.messages[2].acknowledgementActors.isEmpty)
    #expect(model.messages[2].acknowledgementAction(currentUserId: 1)?.expectedRevision == 3)
    #expect(model.messages[0].acknowledgementAction(currentUserId: 1)?.expectedRevision == 1)
    #expect(updatedIDs == [[10], [12], [12]])
  }

  @Test @MainActor
  func optimisticProjectionAppearsRollsBackAndCannotOverwriteConfirmation() throws {
    let queue = try DatabaseQueue(configuration: AppDatabase.makeConfiguration(passphrase: "123"))
    let database = try AppDatabase(queue)
    let publisher = MessagesPublisher(database: database)
    let peer: InlineKit.Peer = .user(id: 2)
    #if os(iOS)
    let active = publisher.activateChat(peer: peer)
    defer { publisher.deactivateChat(active) }
    #endif
    let rows = [Int64(10), 12, 14].map { id in
      FullMessage(
        senderInfo: nil,
        message: InlineKit.Message(messageId: id, fromId: 2, date: Date(), text: "Target",
          peerUserId: 2, peerThreadId: nil, chatId: 100),
        reactions: [], repliedToMessage: nil, attachments: []
      )
    }
    let model = MessagesProgressiveViewModel(
      peer: peer,
      initialState: .init(messages: rows, loadedWindowMetadata: .init(messages: rows, holes: [])),
      database: database,
      publisher: publisher,
      currentUserId: 1
    )
    defer { model.dispose() }

    func cursor(_ maxId: Int64, revision: Int64, cleared: Bool = false) -> FullAcknowledgement {
      FullAcknowledgement(acknowledgement: .init(
        chatId: 100, userId: 1, maxId: maxId, revision: revision, cleared: cleared
      ))
    }
    func row(_ id: Int64) throws -> FullMessage {
      try #require(model.messages.first { $0.message.messageId == id })
    }

    let first = UUID()
    let second = UUID()
    func begin(_ id: Int64, _ request: UUID, clear: Bool = false, replacing: Int64 = 0) -> Bool {
      publisher.beginOptimisticAcknowledgement(
        requestId: request, chatId: 100, userId: 1, maxId: id, cleared: clear,
        replacingRevision: replacing, peer: peer, animated: true
      )
    }
    func restore(_ id: Int64, _ request: UUID, _ previous: FullAcknowledgement? = nil) {
      publisher.restoreOptimisticAcknowledgement(
        requestId: request, chatId: 100, messageId: id, userId: 1, previous: previous, peer: peer, animated: true
      )
    }
    #expect(begin(12, first))
    #expect(begin(14, second))
    #expect(!begin(12, UUID()))
    #expect(try row(12).acknowledgementActors.map(\.acknowledgement.revision) == [-1])
    #expect(try row(12).acknowledgementLabel == "Sending your Ack")
    #expect(try row(10).acknowledgementAction(currentUserId: 1)?.expectedRevision == 0)
    #expect(try row(12).acknowledgementAction(currentUserId: 1) == AcknowledgementAction(
      clear: true, expectedRevision: -1
    ))

    // Replacing a message from GRDB reapplies only its own pending projection.
    publisher.messageUpdatedSync(message: rows[1].message, peer: peer, animated: false)
    #expect(try row(12).acknowledgementActors.map(\.acknowledgement.revision) == [-1])
    restore(12, first)
    #expect(try row(12).acknowledgementActors.isEmpty)
    #expect(try row(14).acknowledgementActors.map(\.acknowledgement.revision) == [-2])

    let confirmed = cursor(10, revision: 7)
    publisher.acknowledgementsChanged([confirmed], peer: peer, animated: true)
    let clear = UUID()
    #expect(begin(10, clear, clear: true, replacing: 7))
    #expect(try row(10).acknowledgementActors.isEmpty)
    #expect(try row(10).acknowledgementAction(currentUserId: 1)?.clear == false)
    restore(10, clear, confirmed)
    #expect(try row(10).acknowledgementActors.map(\.acknowledgement.revision) == [7])

    // Undo while the set is in flight. Its confirmation, enrichment and
    // failure are all stale for the newer gesture.
    let undo = UUID()
    #expect(begin(14, undo, clear: true, replacing: -2))
    publisher.acknowledgementsChanged([cursor(14, revision: 8)], peer: peer, animated: true, confirming: second)
    publisher.enrichOptimisticAcknowledgement(
      requestId: second, chatId: 100, messageId: 14, userId: 1,
      userInfo: .init(user: .init(id: 1, email: nil, firstName: "Actor"), profilePhotos: nil),
      peer: peer, animated: false
    )
    restore(14, second)
    #expect(try row(14).acknowledgementActors.isEmpty)
    #expect(try row(14).currentUserAcknowledgement?.revision == -4)
    publisher.acknowledgementsChanged(
      [cursor(14, revision: 9, cleared: true)], peer: peer, animated: true, confirming: undo
    )
    restore(14, undo, cursor(14, revision: 8))
    #expect(try row(14).currentUserAcknowledgement?.revision == 9)
    #expect(try row(14).acknowledgementActors.isEmpty)
    #expect(try row(10).acknowledgementActors.map(\.acknowledgement.revision) == [7])
  }

  @Test @MainActor
  func undoDuringTheProfileReadLeavesTheFirstAckAdmitted() async throws {
    let queue = try DatabaseQueue(configuration: AppDatabase.makeConfiguration(passphrase: "123"))
    let database = try AppDatabase(queue)
    let publisher = MessagesPublisher(database: database)
    let peer: InlineKit.Peer = .user(id: 2)
    #if os(iOS)
    let active = publisher.activateChat(peer: peer)
    defer { publisher.deactivateChat(active) }
    #endif
    let target = FullMessage(
      senderInfo: nil,
      message: InlineKit.Message(messageId: 12, fromId: 2, date: Date(), text: "Target",
        peerUserId: 2, peerThreadId: nil, chatId: 100),
      reactions: [], repliedToMessage: nil, attachments: []
    )
    let model = MessagesProgressiveViewModel(
      peer: peer,
      initialState: .init(messages: [target], loadedWindowMetadata: .init(messages: [target], holes: [])),
      database: database,
      publisher: publisher,
      currentUserId: 1
    )
    defer { model.dispose() }
    func row() throws -> FullMessage { try #require(model.messages.first) }

    final class Flags: @unchecked Sendable { var returned = false; var profileRead = false }
    let flags = Flags()
    let (gate, open) = AsyncStream<Void>.makeStream()
    let first = UUID()
    let set = AcknowledgeMessagesTransaction(
      message: target, action: try #require(target.acknowledgementAction(currentUserId: 1)),
      currentUserId: 1, optimisticRequestId: first
    )
    let run = Task { @MainActor in
      await set.optimistic(publisher: publisher, currentUserId: { 1 }, loadProfile: {
        for await _ in gate { break }
        flags.profileRead = true
        return .init(user: .init(id: 1, email: nil, firstName: "Actor"), profilePhotos: nil)
      })
      flags.returned = true
    }
    // The runner validates right after optimistic(); it must not wait for the profile.
    for _ in 0 ..< 200 where !flags.returned { try await Task.sleep(for: .milliseconds(10)) }
    #expect(flags.returned)
    #expect(publisher.hasOptimisticAcknowledgement(requestId: first, chatId: 100, messageId: 12, userId: 1))

    // Undo before the profile arrives: the undo takes over, and the late avatar stays out.
    let pending = try #require(try row().currentUserAcknowledgement?.revision)
    let undo = UUID()
    #expect(publisher.beginOptimisticAcknowledgement(
      requestId: undo, chatId: 100, userId: 1, maxId: 12, cleared: true,
      replacingRevision: pending, peer: peer, animated: true
    ))
    open.yield()
    open.finish()
    await run.value
    for _ in 0 ..< 200 where !flags.profileRead { try await Task.sleep(for: .milliseconds(10)) }
    try await Task.sleep(for: .milliseconds(50))
    #expect(flags.profileRead)
    #expect(try row().acknowledgementActors.isEmpty)
    #expect(publisher.hasOptimisticAcknowledgement(requestId: undo, chatId: 100, messageId: 12, userId: 1))
  }

  @Test func transactionCapturesRollbackStateAndOptimisticIdentity() throws {
    var message = FullMessage(
      senderInfo: nil,
      message: InlineKit.Message(messageId: 12, fromId: 2, date: Date(), text: "Target",
        peerUserId: 2, peerThreadId: nil, chatId: 100),
      reactions: [], repliedToMessage: nil, attachments: []
    )
    message.currentUserAcknowledgement = .init(
      chatId: 100, userId: 1, maxId: 10, revision: 7, cleared: false
    )
    #expect(message.acknowledgementAction(currentUserId: 1)?.expectedRevision == 0)
    message.currentUserAcknowledgement = .init(chatId: 100, userId: 1, maxId: 12, revision: 7)
    let requestId = UUID()
    let action = try #require(message.acknowledgementAction(currentUserId: 1))
    #expect(action == AcknowledgementAction(clear: true, expectedRevision: 7))
    let transaction = AcknowledgeMessagesTransaction(
      message: message,
      action: action,
      currentUserId: 1,
      optimisticRequestId: requestId
    )
    #expect(transaction.context.userId == 1)
    #expect(transaction.context.previousAcknowledgement?.maxId == 12)
    #expect(transaction.context.previousAcknowledgement?.revision == 7)
    #expect(transaction.context.optimisticRequestId == requestId)
    let restored = try JSONDecoder().decode(
      AcknowledgeMessagesTransaction.self,
      from: JSONEncoder().encode(transaction)
    )
    #expect(restored.context.previousAcknowledgement == transaction.context.previousAcknowledgement)
    #expect(restored.context.optimisticRequestId == requestId)
  }

  @Test @MainActor
  func replyThreadAnchorDoesNotDisplayOrReceiveAcknowledgements() throws {
    let queue = try DatabaseQueue(configuration: AppDatabase.makeConfiguration(passphrase: "123"))
    let database = try AppDatabase(queue)
    let publisher = MessagesPublisher(database: database)
    let parent: InlineKit.Peer = .thread(id: 100)
    let child: InlineKit.Peer = .thread(id: 200)
    #if os(iOS)
    let active = publisher.activateChat(peer: child)
    defer { publisher.deactivateChat(active) }
    #endif
    let cursor = FullAcknowledgement(acknowledgement: .init(chatId: 100, userId: 1, maxId: 10, revision: 1))
    var anchor = FullMessage(
      senderInfo: nil,
      message: InlineKit.Message(messageId: 10, fromId: 2, date: Date(), text: "Parent",
        peerUserId: nil, peerThreadId: 100, chatId: 100),
      reactions: [], repliedToMessage: nil, attachments: []
    )
    anchor.acknowledgements = [cursor]
    let model = MessagesProgressiveViewModel(
      peer: child,
      initialState: .init(messages: [], threadAnchor: .resolved(anchor), loadedWindowMetadata: .init(messages: [], holes: [])),
      database: database, publisher: publisher, currentUserId: 1
    )
    defer { model.dispose() }
    var count = 0
    model.observe { _ in count += 1 }
    try queue.close()
    publisher.acknowledgementsChanged([cursor], peer: parent, animated: true)
    #expect(model.threadAnchor?.acknowledgementActors.isEmpty == true)
    #expect(count == 0)
  }

  @Test(arguments: [100, 1000], [CGFloat(28), CGFloat(40)])
  func largeCountsReserveLegibleMinimumWidth(count: Int, contentWidth: CGFloat) {
    let minimum = AcknowledgementLayout.pillWidth(actorCount: count)
    let width = max(contentWidth, minimum)
    let shown = AcknowledgementLayout.visibleAvatarCount(actorCount: count, width: width)
    let countSpace = width - AcknowledgementLayout.countOriginX(visibleAvatarCount: shown) - 2
    #expect(shown == 0)
    #expect(countSpace >= AcknowledgementLayout.countWidth(count))
  }

  @Test func compactAggregationUsesAvatarsThenTotalCount() {
    #expect(AcknowledgementLayout.visibleAvatarCount(actorCount: 1, width: 28) == 1)
    #expect(AcknowledgementLayout.visibleAvatarCount(actorCount: 2, width: 37) == 2)
    #expect(AcknowledgementLayout.visibleAvatarCount(actorCount: 3, width: 46) == 3)
    #expect(AcknowledgementLayout.visibleAvatarCount(actorCount: 4, width: 78) == 0)
    #expect(AcknowledgementLayout.visibleAvatarCount(actorCount: 4, width: 28) == 0)
    #expect(AcknowledgementLayout.visibleAvatarCount(actorCount: 2, width: 37, availableAvatarCount: 1) == 0)
    #expect(AcknowledgementLayout.visibleAvatarCount(actorCount: 3, width: 46, availableAvatarCount: 2) == 1)
    #expect(AcknowledgementLayout.pillWidth(actorCount: 1) == 28)
    #expect(AcknowledgementLayout.pillWidth(actorCount: 2) == 37)
    #expect(AcknowledgementLayout.pillWidth(actorCount: 3) == 46)
    #expect(AcknowledgementLayout.pillWidth(actorCount: 4) == 28)
    #expect(AcknowledgementLayout.avatarStride < AcknowledgementLayout.avatarSize)
  }

  @Test(arguments: ["Hello", "😀 Hello", "۱۲۳ Hello", "42 😀", "你好"])
  func ltr(_ text: String) { #expect(!AcknowledgementLayout.isRTL(text)) }

  @Test(arguments: ["سلام", "😀 سلام", "123 שלום", "مرحبا hello"])
  func rtl(_ text: String) { #expect(AcknowledgementLayout.isRTL(text)) }

  @Test func neutralDirectionUsesNativeFallback() {
    #expect(AcknowledgementLayout.isRTL("😀 123", fallback: true))
    #expect(!AcknowledgementLayout.isRTL("😀 123", fallback: false))
  }
}
