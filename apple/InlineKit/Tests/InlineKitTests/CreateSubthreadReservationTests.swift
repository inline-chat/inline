import Foundation
import GRDB
import InlineProtocol
import RealtimeTestSupport
import Synchronization
import Testing

@testable import Auth
@testable import InlineKit
@testable import RealtimeV2

@Suite("Create subthread reservation")
struct CreateSubthreadReservationTests {
  private let accountID: Int64 = 1
  private let parentChatID: Int64 = 10
  private let reservedChatID: Int64 = 70
  private let existingChatID: Int64 = 80

  private func makeDatabase() throws -> AppDatabase {
    let database = AppDatabase.empty()
    try database.dbWriter.write { db in
      try User(id: accountID, email: nil, firstName: "Author").insert(db)
      try Space(id: 5, name: "Space", date: Date()).insert(db)
      try Chat(
        id: parentChatID, date: Date(), type: .thread, title: "Parent", spaceId: 5, isPublic: false
      ).save(db)
    }
    return database
  }

  private var transaction: CreateSubthreadTransaction {
    .createSubthread(parentChatId: parentChatID, parentMessageId: 3, reservedChatId: reservedChatID)
  }

  @Test("the reserved shell inherits the parent's scope and blocks dependents until confirmed")
  func reservedShellIsPendingReplyThread() async throws {
    let database = try makeDatabase()
    try await database.dbWriter.write { db in
      try transaction.saveOptimisticState(db, currentUserId: accountID)
    }

    let (chat, dialog) = try await database.reader.read { db in
      (
        try Chat.fetchOne(db, key: reservedChatID),
        try Dialog.fetchOne(db, key: Dialog.getDialogId(peerThreadId: reservedChatID))
      )
    }
    #expect(chat?.createState == .pending)
    #expect(chat?.parentChatId == parentChatID)
    #expect(chat?.parentMessageId == 3)
    #expect(chat?.spaceId == 5)
    #expect(chat?.isPublic == false)
    #expect(chat?.isUntitled == true)
    #expect(dialog?.chatListHidden == true)
    #expect(transaction.satisfiedBlockersOnSuccess.isEmpty)

    let resolver = ChatTransactionBlockerResolver(database: database)
    #expect(await resolver.state(for: .chatCreated(chatId: reservedChatID)) == .blocked)
  }

  @Test("losing the race removes the shell and fails its dependents, and queued text is still being sent in the other thread")
  func losingReservationMovesUnsentTextToExistingThread() async throws {
    let database = try makeDatabase()
    let drafts = Drafts2(database: database)
    try await database.dbWriter.write { db in
      try transaction.saveOptimisticState(db, currentUserId: accountID)
      var message = Message(
        messageId: -123, randomId: 123, fromId: accountID, date: Date(), text: "First reply",
        peerUserId: nil, peerThreadId: reservedChatID, chatId: reservedChatID, out: true, status: .sending
      )
      try message.saveMessage(db)
      // As sending does: the chat row then references the message being removed.
      try Chat.updateLastMsgId(db, chatId: reservedChatID, lastMsgId: message.messageId, date: message.date)
      try Chat(id: existingChatID, date: Date(), type: .thread, title: "Existing", spaceId: 5).save(db)
    }
    drafts.updateText(peer: .thread(id: reservedChatID), text: "Still typing")
    drafts.updateText(peer: .thread(id: existingChatID), text: "Older draft")

    try await database.dbWriter.write { db in
      try CreateSubthreadTransaction.moveShell(db, from: reservedChatID, to: existingChatID)
    }
    CreateSubthreadTransaction.moveDraft(from: reservedChatID, to: existingChatID, drafts: drafts)

    let leftovers = try await database.reader.read { db in
      (
        try Chat.fetchOne(db, key: reservedChatID),
        try Dialog.fetchOne(db, key: Dialog.getDialogId(peerThreadId: reservedChatID)),
        try Message.filter(Message.Columns.chatId == reservedChatID).fetchCount(db)
      )
    }
    #expect(leftovers.0 == nil)
    #expect(leftovers.1 == nil)
    #expect(leftovers.2 == 0)

    let resolver = ChatTransactionBlockerResolver(database: database)
    #expect(await resolver.state(for: .chatCreated(chatId: reservedChatID)) == .failed)
    #expect(await resolver.state(for: .chatCreated(chatId: existingChatID)) == .satisfied)
    let (recovered, existing) = try await database.reader.read { db in
      (
        try Message.fetchOne(db, key: ["messageId": -123, "chatId": existingChatID]),
        try Chat.fetchOne(db, key: existingChatID)
      )
    }
    #expect(recovered?.text == "First reply")
    #expect(recovered?.status == .sending)
    #expect(recovered?.peerThreadId == existingChatID)
    #expect(existing?.lastMsgId == -123)

    #expect(drafts.load(peer: .thread(id: existingChatID))?.text == "Still typing\n\nOlder draft")
    #expect(drafts.load(peer: .thread(id: reservedChatID))?.text ?? "" == "")
  }

  @Test("redirect retains media identity, caption and retry destination", arguments: ["photo", "document", "voice"])
  @MainActor
  func redirectRetainsPendingMedia(kind: String) async throws {
    let database = try makeDatabase()
    let auth = Auth.mocked(authenticated: true)
    // Retry admission is guarded process-wide by account/chat/message identity.
    // Keep these concurrent parameterized cases independent of each other.
    let messageID: Int64 = kind == "photo" ? -123 : kind == "document" ? -125 : -126
    let captionEntities = MessageEntities.with {
      $0.entities = [.with { $0.type = .bold; $0.offset = 0; $0.length = 7 }]
    }
    let original = try await database.dbWriter.write { db -> InlineKit.Message in
      try transaction.saveOptimisticState(db, currentUserId: accountID)
      try Chat(id: existingChatID, date: Date(), type: .thread, title: "Existing", spaceId: 5).save(db)
      var message = Message(
        messageId: messageID, randomId: -messageID, fromId: accountID, date: Date(), text: "caption",
        peerUserId: nil, peerThreadId: reservedChatID, chatId: reservedChatID, out: true, status: .sending,
        transactionId: "queued-\(kind)", entities: captionEntities
      )
      switch kind {
        case "photo":
          try Photo(id: 1, photoId: -42, format: .jpeg).insert(db)
          try PhotoSize(id: 1, photoId: 1, localPath: "pending-photo.jpg").insert(db)
          message.photoId = -42
        case "document":
          try Document(id: 1, documentId: -52, date: Date(), fileName: "pending.pdf", mimeType: "application/pdf",
                       size: 42, localPath: "pending.pdf").insert(db)
          message.documentId = -52
        default:
          message.setVoiceContent(.with {
            $0.voiceID = -63
            $0.localRelativePath = "pending-voice.m4a"
            $0.mimeType = "audio/mp4"
            $0.duration = 3
          })
      }
      try message.saveMessage(db)
      try Chat.updateLastMsgId(db, chatId: reservedChatID, lastMsgId: messageID, date: message.date)
      var plain = Message(
        messageId: -124, randomId: 124, fromId: accountID, date: Date(), text: "Plain queued reply",
        peerUserId: nil, peerThreadId: reservedChatID, chatId: reservedChatID, out: true, status: .sending
      )
      try plain.saveMessage(db)
      return try #require(try Message.fetchOne(db, key: ["messageId": messageID, "chatId": reservedChatID]))
    }

    try await database.dbWriter.write { db in
      try CreateSubthreadTransaction.moveShell(db, from: reservedChatID, to: existingChatID)
    }
    let plain = try await database.reader.read { db in
      try Message.fetchOne(db, key: ["messageId": -124, "chatId": existingChatID])
    }
    #expect(plain?.text == "Plain queued reply")
    #expect(plain?.status == .sending)
    #expect(try await Chat.sendDestination(
      of: messageID, from: .thread(id: reservedChatID), in: database
    ) == .thread(id: existingChatID), "the upload's send follows the message")
    // A send that fails later can still be retried, in the new thread.
    try await database.dbWriter.write { db in
      _ = try Message.filter(Message.Columns.messageId == messageID)
        .updateAll(db, Message.Columns.status.set(to: MessageSendingStatus.failed.rawValue))
    }
    let recovered = try await database.reader.read { db in
      try #require(try FullMessage.queryRequest(currentUserId: accountID)
        .filter(Column("chatId") == existingChatID && Column("messageId") == messageID).fetchOne(db))
    }
    #expect(recovered.message.globalId == original.globalId)
    #expect(recovered.message.randomId == original.randomId)
    #expect(recovered.message.status == .failed)
    #expect(recovered.message.chatId == existingChatID)
    #expect(recovered.message.peerThreadId == existingChatID)
    #expect(recovered.message.peerUserId == nil)
    #expect(recovered.message.text == original.text)
    #expect(recovered.message.entities == original.entities)
    #expect(recovered.message.transactionId == original.transactionId)
    let media = FailedMessageResender.mediaItems(for: recovered)
    #expect(media.count == 1)
    #expect(media.first?.getLocalPath() == (kind == "photo" ? "pending-photo.jpg" : kind == "document" ? "pending.pdf" : "pending-voice.m4a"))

    let resolver = ChatTransactionBlockerResolver(database: database)
    #expect(await resolver.state(for: .chatCreated(chatId: reservedChatID)) == .failed)
    #expect(await resolver.state(for: .chatCreated(chatId: existingChatID)) == .satisfied)
    var retry: TransactionSendMessage?
    try await FailedMessageResender.resend(recovered, database: database, auth: auth.handle) {
      retry = $0
      // Inspect admission without sending or replacing the recoverable row.
      return false
    }
    #expect(retry?.peerId == .thread(id: existingChatID))
    #expect(retry?.chatId == existingChatID)
    #expect(retry?.attachments.first?.media.getLocalPath() == media.first?.getLocalPath())
  }

  @Test("a thread opened again before the parent message knows of it is reused, unless its creation failed")
  func existingReplyThreadIsReused() async throws {
    let database = try makeDatabase()
    let parentChatID = parentChatID
    func replyThreadID() async throws -> Int64? {
      try await database.reader.read { db in
        try Chat.replyThread(db, parentChatId: parentChatID, parentMessageId: 3)?.id
      }
    }
    func insert(_ id: Int64, _ state: ChatCreateState?) async throws {
      try await database.dbWriter.write { db in
        try Chat(
          id: id, date: Date(), type: .thread, title: nil, spaceId: nil, parentChatId: parentChatID, parentMessageId: 3,
          createState: state
        ).save(db)
      }
    }

    #expect(try await replyThreadID() == nil)
    try await insert(60, .failed)
    #expect(try await replyThreadID() == nil)
    try await insert(reservedChatID, .pending)
    #expect(try await replyThreadID() == reservedChatID)
    try await insert(existingChatID, nil)
    #expect(try await replyThreadID() == existingChatID)
  }

  @Test("waiting for a chat's creation ends once it is confirmed, fails or goes away", arguments: ["confirmed", "failed", "gone"])
  func waitsUntilCreated(outcome: String) async throws {
    let database = try makeDatabase()
    let chatID = reservedChatID
    try await database.dbWriter.write { db in
      try transaction.saveOptimisticState(db, currentUserId: accountID)
    }
    let finished = Mutex(false)
    let wait = Task {
      defer { finished.withLock { $0 = true } }
      return try await Chat.waitUntilCreated(chatId: chatID, in: database)
    }
    try await Task.sleep(for: .milliseconds(100))
    #expect(!finished.withLock { $0 }, "still pending")
    try await database.dbWriter.write { db in
      switch outcome {
        case "confirmed":
          _ = try Chat.filter(key: chatID).updateAll(db, Chat.Columns.createState.set(to: nil))
        case "failed":
          _ = try Chat.filter(key: chatID)
            .updateAll(db, Chat.Columns.createState.set(to: ChatCreateState.failed.rawValue))
        default:
          try Dialog.deleteOne(db, key: Dialog.getDialogId(peerThreadId: chatID))
          try Chat.deleteOne(db, key: chatID)
      }
    }
    #expect(try await wait.value == (outcome == "confirmed"))
  }

  @Test("a creation whose answer was lost is sent again only for a reply thread, which the server keeps unique")
  func replaysOnlyReplyThreads() {
    #expect(transaction.effectiveReconnectReplayPolicy == .replaySafe)
    let subthread = CreateSubthreadTransaction.createSubthread(parentChatId: parentChatID, parentMessageId: nil)
    #expect(subthread.effectiveReconnectReplayPolicy == .neverReplay)
  }

  @Test("switching to a thread that already has replies, none stored here, brings the sent and typed text")
  @MainActor
  func redirectsToThreadWithUnknownLastMessage() async throws {
    let database = AppDatabase.shared
    try #require(!database.isPersistent)
    let parentID: Int64 = 9_410_010, reservedID: Int64 = 9_410_070, existingID: Int64 = 9_410_080
    try await database.dbWriter.write { db in
      try Chat(id: parentID, date: Date(), type: .thread, title: "Parent", spaceId: nil).save(db)
    }
    let transaction = CreateSubthreadTransaction.createSubthread(
      parentChatId: parentID, parentMessageId: 3, reservedChatId: reservedID
    )
    try await database.dbWriter.write { db in
      try transaction.saveOptimisticState(db, currentUserId: nil)
      try User(id: 9_410_001, email: nil, firstName: "Author").save(db)
      var message = Message(
        messageId: -9_410_123, randomId: 9_410_123, fromId: 9_410_001, date: Date(), text: "Sent early",
        peerUserId: nil, peerThreadId: reservedID, chatId: reservedID, out: true, status: .sending
      )
      try message.saveMessage(db)
      try Chat.updateLastMsgId(db, chatId: reservedID, lastMsgId: message.messageId, date: message.date)
      try Drafts.shared.save(db, peerId: .thread(id: reservedID), draft: MessageDraft(text: "Still ty", entities: nil))
    }
    let composer = NotificationCenter.default.addObserver(
      forName: OpenComposerDraftRequest.notification, object: nil, queue: nil
    ) { notification in
      let request = notification.object as? OpenComposerDraftRequest
      MainActor.assumeIsolated {
        guard let request, request.peer == .thread(id: reservedID) else { return }
        request.answer(MessageDraft(text: "Still typing", entities: nil))
      }
    }
    defer { NotificationCenter.default.removeObserver(composer) }

    var redirect: ReplyThreadRedirect?
    let observer = NotificationCenter.default.addObserver(
      forName: ReplyThreadRedirect.notification, object: nil, queue: nil
    ) { notification in
      let value = notification.object as? ReplyThreadRedirect
      MainActor.assumeIsolated { if value?.reservedChatId == reservedID { redirect = value } }
    }
    defer { NotificationCenter.default.removeObserver(observer) }

    try await transaction.apply(.createSubthread(.with {
      $0.chat = .with {
        $0.id = existingID
        $0.parentChatID = parentID
        $0.parentMessageID = 3
        $0.lastMsgID = 7
        $0.peerID = .with { $0.chat = .with { $0.chatID = existingID } }
      }
    }))

    #expect(redirect == ReplyThreadRedirect(reservedChatId: reservedID, chatId: existingID))
    let chats = try await database.reader.read { db in
      (try Chat.fetchOne(db, key: reservedID), try Chat.fetchOne(db, key: existingID))
    }
    #expect(chats.0 == nil)
    #expect(chats.1 != nil)
    #expect(chats.1?.createState == nil)
    let (message, dialog, isEmpty) = try await database.reader.read { db in
      (
        try Message.fetchOne(db, key: ["messageId": -9_410_123, "chatId": existingID]),
        try Dialog.fetchOne(db, key: Dialog.getDialogId(peerThreadId: existingID)),
        try DataManager.isUntitledAndEmpty(db, threadId: existingID)
      )
    }
    #expect(message?.status == .sending)
    #expect(dialog?.draftMessage?.text == "Still typing")
    #expect(dialog?.chatListHidden == true)
    #expect(!isEmpty, "leaving the thread must not delete it")
  }

  /// A thread opened on a reserved id, with messages sent into it before the server answered.
  private func saveEarlySends(
    _ texts: [String], parentID: Int64, reservedID: Int64
  ) async throws -> (creation: CreateSubthreadTransaction, sends: [SendMessageTransaction]) {
    let creation = CreateSubthreadTransaction.createSubthread(
      parentChatId: parentID, parentMessageId: 3, reservedChatId: reservedID
    )
    let sends = texts.map {
      SendMessageTransaction.sendMessage(
        text: $0, peerId: .thread(id: reservedID), chatId: reservedID, sendMode: .modeSilent
      )
    }
    try await AppDatabase.shared.dbWriter.write { db in
      try User(id: parentID, email: nil, firstName: "Author").save(db)
      try Chat(id: parentID, date: Date(), type: .thread, title: "Parent", spaceId: nil).save(db)
      try creation.saveOptimisticState(db, currentUserId: nil)
      for send in sends {
        var message = Message(
          messageId: send.context.temporaryMessageId, randomId: send.context.randomId, fromId: parentID, date: Date(),
          text: send.context.text, peerUserId: nil, peerThreadId: reservedID, chatId: reservedID, out: true,
          status: .sending
        )
        try message.saveMessage(db)
        try Chat.updateLastMsgId(db, chatId: reservedID, lastMsgId: message.messageId, date: message.date)
      }
    }
    return (creation, sends)
  }

  /// A client that starts with this work saved by its last run.
  private func restarted(
    with transactions: [any Transaction2], _ server: TestServer,
    _ body: (RealtimeV2, DefaultTransactionPersistenceHandler, TransactionOwner) async throws -> Void
  ) async throws {
    let auth = Auth.mocked(authenticated: true)
    let account = try auth.handle.beginAccountMutation()
    let owner = TransactionOwner(accountID: account.userID, generation: account.generation)
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent("inline-subthread-\(UUID())")
    defer { try? FileManager.default.removeItem(at: folder) }
    let saved = DefaultTransactionPersistenceHandler(baseDirectory: folder)
    for (index, transaction) in transactions.enumerated() {
      let date = Date().addingTimeInterval(Double(index - transactions.count))
      try await saved.saveTransaction(.init(id: .generate(), date: date, transaction: transaction), for: owner)
    }
    let store = TestStore(lastSyncDate: 1)
    let realtime = RealtimeV2(
      transport: server, auth: auth.handle, applyUpdates: store, syncStorage: store,
      persistenceHandler: saved, blockerResolver: ChatTransactionBlockerResolver()
    )
    do {
      try await body(realtime, saved, owner)
    } catch {
      await realtime.prepareForTermination()
      throw error
    }
    await realtime.prepareForTermination()
  }

  @Test("messages sent before the switch go out in the existing thread, once, in order and ahead of newer ones")
  func earlySendsFollowToExistingThread() async throws {
    try #require(!AppDatabase.shared.isPersistent)
    let parentID: Int64 = 9_420_010, reservedID: Int64 = 9_420_070, existingID: Int64 = 9_420_080
    let (creation, sends) = try await saveEarlySends(["one", "two"], parentID: parentID, reservedID: reservedID)
    let answer = Gate()
    let server = TestServer { call in
      switch call.method {
      case .createSubthread:
        await answer.pass()
        return .result(.createSubthread(.with {
          $0.chat = .with {
            $0.id = existingID
            $0.parentChatID = parentID
            $0.parentMessageID = 3
            $0.peerID = .with { $0.chat = .with { $0.chatID = existingID } }
          }
        }))
      case .sendMessage:
        return .result(.sendMessage(.init()))
      default: return nil
      }
    }
    try await restarted(with: [creation] + sends, server) { realtime, _, _ in
      #expect(await eventually { await answer.arrivals == 1 })
      try await Task.sleep(for: .milliseconds(50))
      #expect(await server.count(of: .sendMessage) == 0, "nothing is sent before the server answers")
      await answer.open()
      #expect(await eventually {
        await (try? AppDatabase.shared.reader.read { db in try Chat.fetchOne(db, key: reservedID) == nil }) == true
      })
      _ = await realtime.sendQueued(SendMessageTransaction.sendMessage(
        text: "three", peerId: .thread(id: existingID), chatId: existingID
      ))
      #expect(await eventually { await server.count(of: .sendMessage) == 3 })
    }
    let sent = await server.calls.filter { $0.method == .sendMessage }.map(\.sendMessage)
    #expect(sent.map(\.message) == ["one", "two", "three"])
    #expect(sent.allSatisfy { $0.peerID.chat.chatID == existingID })
    #expect(sent.prefix(2).map(\.randomID) == sends.map(\.context.randomId))
    #expect(sent.prefix(2).allSatisfy { $0.sendMode == .modeSilent })
  }

  @Test("a send whose message was cancelled, failed or never moved isn't sent elsewhere", arguments: ["cancelled", "failed", "stayed"])
  func sendWithoutMovedMessageFails(outcome: String) async throws {
    try #require(!AppDatabase.shared.isPersistent)
    let base: Int64 = outcome == "cancelled" ? 9_430_000 : outcome == "failed" ? 9_440_000 : 9_450_000
    let reservedID = base + 70, existingID = base + 80
    let (creation, sends) = try await saveEarlySends(["one"], parentID: base + 10, reservedID: reservedID)
    if outcome == "stayed" {
      await creation.commitOutcomeUnknown()
    } else {
      try await AppDatabase.shared.dbWriter.write { db in
        try Chat(id: existingID, date: Date(), type: .thread, title: "Existing", spaceId: nil).save(db)
        try CreateSubthreadTransaction.moveShell(db, from: reservedID, to: existingID)
        let moved = Message.filter(Message.Columns.messageId == sends[0].context.temporaryMessageId)
        if outcome == "cancelled" {
          try Chat.filter(key: existingID).updateAll(db, Chat.Columns.lastMsgId.set(to: nil))
          _ = try moved.deleteAll(db)
        } else {
          _ = try moved.updateAll(db, Message.Columns.status.set(to: MessageSendingStatus.failed.rawValue))
        }
      }
    }
    let server = TestServer()
    try await restarted(with: sends, server) { realtime, saved, owner in
      #expect(await eventually { await (try? saved.loadTransactions(for: owner).isEmpty) == true })
      #expect(await eventually { await realtime.session?.isOnline == true })
      try await Task.sleep(for: .milliseconds(50))
      #expect(await server.count(of: .sendMessage) == 0)
    }
  }

  @Test("giving up on a message after it moved removes it from the thread it moved to", arguments: ["text", "media", "background"])
  @MainActor
  func cancellingMovedSendRemovesIt(kind: String) async throws {
    try #require(!AppDatabase.shared.isPersistent)
    let base: Int64 = kind == "text" ? 9_470_000 : kind == "media" ? 9_480_000 : 9_490_000
    let reservedID = base + 70, existingID = base + 80
    let (_, sends) = try await saveEarlySends(["one"], parentID: base + 10, reservedID: reservedID)
    let send = sends[0]
    let messageID = send.context.temporaryMessageId
    let early = try await AppDatabase.shared.dbWriter.write { db in
      let early = try #require(try Message.fetchOne(db, key: ["messageId": messageID, "chatId": reservedID]))
      try Chat(id: existingID, date: Date(), type: .thread, title: "Existing", spaceId: nil).save(db)
      try CreateSubthreadTransaction.moveShell(db, from: reservedID, to: existingID)
      return early
    }
    switch kind {
      case "text":
        await send.cancelled()
      case "media":
        await (try #require(TransactionSendMessage(recovering: early, mediaItems: []))).rollback()
      default:
        PendingMediaSends.deleteUnsent([PendingMediaSend(
          transactionId: UUID().uuidString, chatId: reservedID, peerId: .thread(id: reservedID),
          temporaryMessageId: messageID, media: []
        )])
    }
    let (left, lastID) = try await AppDatabase.shared.reader.read { db in
      (try Message.pending(db, temporaryId: messageID), try Chat.fetchOne(db, key: existingID)?.lastMsgId)
    }
    #expect(left == nil, "or it would be sent on the next launch")
    #expect(lastID == nil)
  }

  @Test("a message moved to a new attempt waits for that thread, then goes out there")
  func earlySendFollowsNewAttempt() async throws {
    try #require(!AppDatabase.shared.isPersistent)
    let parentID: Int64 = 9_460_010, firstID: Int64 = 9_460_070, secondID: Int64 = 9_460_071
    let (_, sends) = try await saveEarlySends(["one"], parentID: parentID, reservedID: firstID)
    let messageID = sends[0].context.temporaryMessageId
    try await AppDatabase.shared.dbWriter.write { db in
      _ = try CreateSubthreadTransaction.createSubthread(
        parentChatId: parentID, parentMessageId: 3, reservedChatId: secondID
      ).saveOptimisticState(db, currentUserId: nil)
    }
    let server = TestServer { $0.method == .sendMessage ? .result(.sendMessage(.init())) : nil }
    try await restarted(with: sends, server) { realtime, _, _ in
      #expect(await eventually { await realtime.session?.isOnline == true })
      let media = Task { try await Chat.sendDestination(of: messageID, from: .thread(id: firstID), in: .shared) }
      try await Task.sleep(for: .milliseconds(50))
      #expect(await server.count(of: .sendMessage) == 0, "the new thread isn't created yet")

      try await AppDatabase.shared.dbWriter.write { db in
        _ = try Chat.filter(key: secondID).updateAll(db, Chat.Columns.createState.set(to: nil))
      }
      await realtime.satisfyTransactionBlockers([.chatCreated(chatId: secondID)])
      #expect(await eventually { await server.count(of: .sendMessage) == 1 })
      #expect(await server.calls.last?.sendMessage.peerID.chat.chatID == secondID)
      let destination = try await media.value
      #expect(destination == .thread(id: secondID))
    }
  }

  @Test("trying again after a failed creation takes over the failed thread's messages and draft")
  func retryTakesOverFailedShell() async throws {
    let database = try makeDatabase()
    let failedID: Int64 = 60
    let (moved, message, draft, failed, last) = try await database.dbWriter.write { db in
      try CreateSubthreadTransaction.createSubthread(
        parentChatId: parentChatID, parentMessageId: 3, reservedChatId: failedID
      ).saveOptimisticState(db, currentUserId: accountID)
      try Chat.filter(key: failedID)
        .updateAll(db, Chat.Columns.createState.set(to: ChatCreateState.failed.rawValue))
      var message = Message(
        messageId: -123, randomId: 123, fromId: accountID, date: Date(), text: "Never sent",
        peerUserId: nil, peerThreadId: failedID, chatId: failedID, out: true, status: .failed
      )
      try message.saveMessage(db)
      try Chat.updateLastMsgId(db, chatId: failedID, lastMsgId: message.messageId, date: message.date)
      try Drafts.shared.save(db, peerId: .thread(id: failedID), draft: MessageDraft(text: "Typed", entities: nil))
      // A thread of another message stays out of it.
      try Chat(
        id: 61, date: Date(), type: .thread, title: nil, spaceId: nil, parentChatId: parentChatID, parentMessageId: 4,
        createState: .failed
      ).save(db)

      let moved = try transaction.saveOptimisticState(db, currentUserId: accountID)
      #expect(try Chat.fetchOne(db, key: 61) != nil)
      return (
        moved,
        try Message.fetchOne(db, key: ["messageId": -123, "chatId": reservedChatID]),
        try Dialog.fetchOne(db, key: Dialog.getDialogId(peerThreadId: reservedChatID))?.draftMessage?.text,
        try Chat.fetchOne(db, key: failedID),
        try Chat.fetchOne(db, key: reservedChatID)?.lastMsgId
      )
    }
    #expect(moved == [failedID])
    #expect(message?.text == "Never sent")
    #expect(message?.status == .failed)
    #expect(draft == "Typed")
    #expect(failed == nil)
    #expect(last == -123)
  }

  @Test("a cancelled creation removes its thread, unless the thread holds something", arguments: [false, true])
  func cancelledCreationKeepsContent(hasMessage: Bool) async throws {
    let database = try makeDatabase()
    let state = try await database.dbWriter.write { db in
      try transaction.saveOptimisticState(db, currentUserId: accountID)
      if hasMessage {
        var message = Message(
          messageId: -123, randomId: 123, fromId: accountID, date: Date(), text: "Never sent",
          peerUserId: nil, peerThreadId: reservedChatID, chatId: reservedChatID, out: true, status: .failed
        )
        try message.saveMessage(db)
      }
      try CreateSubthreadTransaction.removeCancelledShell(db, chatId: reservedChatID)
      #expect(try Message.filter(Message.Columns.chatId == reservedChatID).fetchCount(db) == (hasMessage ? 1 : 0))
      return try Chat.fetchOne(db, key: reservedChatID).map(\.createState)
    }
    #expect(state == (hasMessage ? .some(.failed) : nil))
  }

  @Test("a failed thread that turns out to hold others' messages is left alone and doesn't stop a new one")
  func retryLeavesUnexpectedShell() async throws {
    let database = try makeDatabase()
    let failedID: Int64 = 60
    try await database.dbWriter.write { db in
      try Chat(
        id: failedID, date: Date(), type: .thread, title: nil, spaceId: nil, parentChatId: parentChatID,
        parentMessageId: 3, createState: .failed
      ).save(db)
      var message = Message(
        messageId: 1, fromId: accountID, date: Date(), text: "Received",
        peerUserId: nil, peerThreadId: failedID, chatId: failedID, out: false
      )
      try message.saveMessage(db)
      #expect(try transaction.saveOptimisticState(db, currentUserId: accountID) == [])
      #expect(try Chat.fetchOne(db, key: reservedChatID) != nil)
      #expect(try Message.fetchOne(db, key: ["messageId": 1, "chatId": failedID]) != nil)
    }
  }

  @Test("an untitled thread counts as empty only without a message, sent or not, and without a draft")
  func untitledThreadIsEmpty() async throws {
    let database = try makeDatabase()
    let peer = Peer.thread(id: reservedChatID)
    let chatID = reservedChatID
    @Sendable func isEmpty(_ db: Database) throws -> Bool { try DataManager.isUntitledAndEmpty(db, threadId: chatID) }
    try await database.dbWriter.write { db in
      #expect(try !isEmpty(db), "unknown thread")
      try transaction.saveOptimisticState(db, currentUserId: accountID)
      #expect(try isEmpty(db))

      try Drafts.shared.save(db, peerId: peer, draft: MessageDraft(text: "Typed", entities: nil))
      #expect(try !isEmpty(db))
      try Drafts.shared.save(db, peerId: peer, draft: MessageDraft(text: " ", entities: nil))
      #expect(try isEmpty(db))

      // Without the chat pointing at it, as a message moved or delivered separately can be.
      var message = Message(
        messageId: -123, randomId: 123, fromId: accountID, date: Date(), text: "Unsent",
        peerUserId: nil, peerThreadId: reservedChatID, chatId: reservedChatID, out: true, status: .failed
      )
      try message.saveMessage(db)
      #expect(try Chat.fetchOne(db, key: reservedChatID)?.lastMsgId == nil)
      #expect(try !isEmpty(db))
    }
  }

  @Test("an open composer's text replaces the saved draft, even when it is empty", arguments: ["Typing", "", nil])
  func openDraftReplacesSavedDraft(open: String?) async throws {
    let database = try makeDatabase()
    let draft = try await database.dbWriter.write { db in
      try transaction.saveOptimisticState(db, currentUserId: accountID)
      let existing = Chat(id: existingChatID, date: Date(), type: .thread, title: "Existing", spaceId: 5)
      try existing.save(db)
      try Dialog(optimisticForChat: existing).save(db)
      try Drafts.shared.save(db, peerId: .thread(id: reservedChatID), draft: MessageDraft(text: "Saved", entities: nil))
      try Drafts.shared.save(db, peerId: .thread(id: existingChatID), draft: MessageDraft(text: "Older", entities: nil))
      try CreateSubthreadTransaction.moveShell(
        db, from: reservedChatID, to: existingChatID, openDraft: open.map { MessageDraft(text: $0, entities: nil) }
      )
      return try Dialog.fetchOne(db, key: Dialog.getDialogId(peerThreadId: existingChatID))?.draftMessage?.text
    }
    #expect(draft == (open == "Typing" ? "Typing\n\nOlder" : open == "" ? "Older" : "Saved\n\nOlder"))
  }

  @Test("the open composer's text replaces a saved draft, and an empty composer drops it")
  @MainActor
  func openComposerAnswersDraftRequest() {
    let peer = Peer.thread(id: reservedChatID)
    #expect(OpenComposerDraftRequest.send(for: peer) == nil)

    func observe(_ text: String) -> NSObjectProtocol {
      NotificationCenter.default.addObserver(
        forName: OpenComposerDraftRequest.notification, object: nil, queue: nil
      ) { notification in
        let request = notification.object as? OpenComposerDraftRequest
        MainActor.assumeIsolated {
          guard let request, request.peer == peer else { return }
          request.answer(MessageDraft(text: text, entities: nil))
        }
      }
    }
    let empty = observe("")
    defer { NotificationCenter.default.removeObserver(empty) }
    #expect(OpenComposerDraftRequest.send(for: peer)?.text == "")
    let typed = observe("Still typing")
    defer { NotificationCenter.default.removeObserver(typed) }
    let emptyAgain = observe("")
    defer { NotificationCenter.default.removeObserver(emptyAgain) }
    #expect(OpenComposerDraftRequest.send(for: peer)?.text == "Still typing")
    #expect(OpenComposerDraftRequest.send(for: .thread(id: existingChatID)) == nil)
  }

  @Test("redirect merges remaining draft text, formatting and attachments without clearing the target draft")
  func redirectPreservesBothComposerDrafts() throws {
    let database = try makeDatabase()
    let drafts = Drafts2(database: database)
    let source = Peer.thread(id: reservedChatID)
    let target = Peer.thread(id: existingChatID)
    let sourceText = "draft 🦜"
    let sourceRevision = drafts.updateText(peer: source, text: sourceText)
    drafts.updateEntities(peer: source, entities: .with {
      $0.entities = [.with { $0.type = .bold; $0.offset = 0; $0.length = 5 }]
    }, forRevision: sourceRevision)
    let targetRevision = drafts.updateText(peer: target, text: "older")
    drafts.updateEntities(peer: target, entities: .with {
      $0.entities = [.with { $0.type = .italic; $0.offset = 0; $0.length = 5 }]
    }, forRevision: targetRevision)
    drafts.appendAttachment(peer: source, media: .voice(.with {
      $0.voiceID = -63; $0.localRelativePath = "pending-voice.m4a"
    }))
    drafts.appendAttachment(peer: target, media: .document(DocumentInfo(document: Document(
      id: 1, documentId: -52, date: Date(), fileName: "pending.pdf", mimeType: "application/pdf",
      size: 42, localPath: "pending.pdf"
    ))))

    CreateSubthreadTransaction.moveDraft(from: reservedChatID, to: existingChatID, drafts: drafts)
    let merged = try #require(drafts.load(peer: target))
    #expect(merged.text == "draft 🦜\n\nolder")
    #expect(merged.attachments.map { $0.media.getLocalPath() } == ["pending.pdf", "pending-voice.m4a"])
    #expect(merged.entities?.entities.map(\.offset) == [0, Int64(sourceText.utf16.count + 2)])
    #expect(drafts.load(peer: source)?.isEmpty ?? true)

    // A retried create result must not duplicate the recovered composer content.
    CreateSubthreadTransaction.moveDraft(from: reservedChatID, to: existingChatID, drafts: drafts)
    #expect(drafts.load(peer: target)?.text == merged.text)
    #expect(drafts.load(peer: target)?.attachments.map(\.id) == merged.attachments.map(\.id))
  }

  @Test("a colliding target identity never replaces another message")
  func redirectCollisionRollsBackWithoutLosingEitherMessage() async throws {
    let database = try makeDatabase()
    try await database.dbWriter.write { db in
      try transaction.saveOptimisticState(db, currentUserId: accountID)
      try Chat(id: existingChatID, date: Date(), type: .thread, title: "Existing", spaceId: 5).save(db)
      for chatId in [reservedChatID, existingChatID] {
        var message = Message(
          messageId: -123, randomId: chatId, fromId: accountID, date: Date(), text: "Message \(chatId)",
          peerUserId: nil, peerThreadId: chatId, chatId: chatId, out: true, status: .sending
        )
        message.setVoiceContent(.with { $0.voiceID = -63; $0.localRelativePath = "pending-voice.m4a" })
        try message.saveMessage(db)
      }
    }
    await #expect(throws: (any Error).self) {
      try await database.dbWriter.write { db in
        try CreateSubthreadTransaction.moveShell(db, from: reservedChatID, to: existingChatID)
      }
    }
    let retained = try await database.reader.read { db in
      try Message.order(Message.Columns.chatId).fetchAll(db)
    }
    #expect(retained.map(\.text) == ["Message 70", "Message 80"])
    #expect(retained.allSatisfy { $0.status == .sending })
    #expect(try await database.reader.read { db in try Chat.fetchOne(db, key: reservedChatID) } != nil)
  }
}
