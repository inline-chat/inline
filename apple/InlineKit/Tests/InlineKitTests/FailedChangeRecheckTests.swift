@testable import Auth
import Foundation
import GRDB
@testable import InlineKit
import InlineProtocol
import RealtimeTestSupport
@testable import RealtimeV2
import Testing

/// A change shows before the server has it. When it fails, or nothing can tell whether it ran,
/// this device reads what the server has instead.
@Suite("Changes that failed")
struct FailedChangeRecheckTests {
  private static let peer = InlineKit.Peer.thread(id: 912_001)

  private static let changes: [(any Transaction2, InlineProtocol.Method)] = [
    (MoveThreadTransaction(chatID: 912_001, spaceID: 5), .getChat),
    (UpdateChatVisibilityTransaction(chatID: 912_001, isPublic: false, participantIDs: [1]), .getChat),
    (UpdateChatInfoTransaction(chatID: 912_001, title: "New", emoji: nil), .getChat),
    (SetChatAutoDeleteTransaction(peerId: peer, chatId: 912_001, period: 60, previousPeriod: nil), .getChat),
    (PinMessageTransaction(peer: peer, messageId: 3, unpin: false), .getChat),
    (UnpinAllMessagesTransaction(peer: peer), .getChat),
    (UpdateDialogFollowModeTransaction(peerId: peer, selection: .following), .getChat),
    (ShowInChatListTransaction(peerId: peer), .getChat),
    (UpdateDialogNotificationSettingsTransaction(peerId: peer, selection: .none), .getChat),
    (UpdateDialogOpenTransaction(peerId: peer, open: false), .getChat),
    (UpdateDialogOrderTransaction(peerId: peer, pinned: true), .getChat),
    (MarkAsUnreadTransaction(peerId: peer), .getChat),
    (ReadMessagesTransaction(peerId: peer, maxId: nil), .getChat),
    (ReadActivityTransaction(allIn: peer, chatId: 912_001, kinds: [.mention], maxId: nil), .getChat),
    (RemoveChatParticipantTransaction(chatID: 912_001, userID: 7), .getChatParticipants),
    (DeleteMemberTransaction(spaceId: 912_002, userId: 7), .getSpaceMembers),
  ]

  @Test("what the server refused is read from the server again", arguments: changes.indices)
  func refused(index: Int) async throws {
    let (change, read) = Self.changes[index]
    let (server, realtime) = Self.client { call in
      call.method == change.method ? .error(.with { $0.code = 400; $0.errorCode = .badRequest }) : nil
    }
    await realtime.sendQueued(change)
    #expect(await eventually { await server.count(of: read) == 1 })
    #expect(await server.count(of: change.method) == 1)
    await realtime.prepareForTermination()
  }

  @Test("what may have run is read from the server at the next launch", arguments: changes.indices)
  func unknown(index: Int) async throws {
    let (change, read) = Self.changes[index]
    let record = TransactionWrapper(
      id: .generate(), date: Date(timeIntervalSinceNow: -25 * 3600), transaction: change,
      dispatchPhase: .mayHaveExecuted
    )
    let (server, realtime) = Self.client(saved: record) { _ in nil }
    #expect(await eventually { await server.count(of: read) == 1 })
    #expect(await server.count(of: change.method) == 0)
    await realtime.prepareForTermination()
  }

  @Test("a saved recheck is one again after a restart")
  func survivesRestart() throws {
    let rechecks: [any Transaction2] = [
      GetChatTransaction(peer: Self.peer).asRecheck,
      GetChatParticipantsTransaction(chatID: 912_001).asRecheck,
      GetSpaceMembersTransaction(spaceId: 912_002).asRecheck,
    ]
    for recheck in rechecks {
      let restored = try TransactionTypeRegistry.decodeTransaction(
        type: TransactionTypeRegistry.typeString(for: recheck), data: JSONEncoder().encode(recheck)
      )
      guard case .mutation = restored.type else {
        Issue.record("\(restored.method) would not be saved")
        continue
      }
      #expect(restored.effectiveReconnectReplayPolicy == .replaySafe)
    }
  }

  @Test("a recheck also clears what the server has nothing for", arguments: [true, false])
  func clears(isRecheck: Bool) throws {
    let queue = try Self.database()
    try queue.write { db in
      let read = try Self.prepared(isRecheck: isRecheck, db)
      try GetChatTransaction.apply(Self.answer(seq: 4), context: read.context, isRecheck: isRecheck, db: db)
      let chat = try #require(try Chat.fetchOne(db, id: 7))
      let dialog = try #require(try Dialog.get(peerId: .thread(id: 7)).fetchOne(db))
      #expect(chat.spaceId == nil)
      #expect(chat.isPublic == false)
      #expect(chat.emoji == nil)
      #expect(chat.autoDeletePeriod == nil)
      #expect(dialog.open == false)
      #expect(dialog.pinned != true)
      #expect(dialog.unreadMark != true)
      #expect(dialog.chatListHidden == true)
      #expect(try PinnedMessage.fetchCount(db) == 0)
      // An ordinary read may be older than a choice made here.
      #expect(chat.title == (isRecheck ? nil : "Local"))
      #expect(dialog.followMode == (isRecheck ? nil : .following))
      #expect(dialog.notificationSettings == (isRecheck ? nil : .with { $0.mode = .none }))
    }
  }

  @Test("a recheck that is older than this device asks again", arguments: [true, false])
  func older(isRecheck: Bool) throws {
    let queue = try Self.database()
    try queue.write { db in
      let read = try Self.prepared(isRecheck: isRecheck, db)
      let apply = {
        try GetChatTransaction.apply(Self.answer(seq: 3), context: read.context, isRecheck: isRecheck, db: db)
      }
      if isRecheck {
        #expect(throws: HistoryPageAdmissionError.stale) { try apply() }
      } else {
        try apply()
      }
      #expect(try Chat.fetchOne(db, id: 7)?.title == "Local")
    }
  }

  @Test("mentions show again when nothing can tell whether they were read")
  func activityShowsAgain() async throws {
    let chatId: Int64 = 912_003
    let database = AppDatabase.shared.dbWriter
    try await database.write { db in
      try Chat(id: chatId, date: Date(), type: .thread, title: nil, spaceId: nil).insert(db)
      try ChatActivityItem(chatId: chatId, messageId: 3, kind: .mention).insert(db)
    }
    let isPending = {
      try await database.read { db in
        try ChatActivityItem.filter(ChatActivityItem.Columns.chatId == chatId).fetchOne(db)?.pendingRead
      }
    }
    let read = ReadActivityTransaction(peerId: .thread(id: chatId), chatId: chatId, messageIds: [3])
    await read.optimistic()
    #expect(try await isPending() == true)
    await read.commitOutcomeUnknown()
    #expect(try await isPending() == false)
  }

  @Test("a chat the server did not mark as read is unread again")
  func refusedRead() async throws {
    let peer = InlineKit.Peer.thread(id: 912_004)
    try await AppDatabase.shared.dbWriter.write { db in
      let chat = Chat(id: 912_004, date: Date(), type: .thread, title: nil, spaceId: nil)
      try chat.insert(db)
      // `UnreadManager` cleared the mark before it asked.
      try Dialog(optimisticForChat: chat).insert(db)
    }
    let (server, realtime) = Self.client { call in
      call.method == .readMessages ? .error(.with { $0.code = 400; $0.errorCode = .badRequest }) : nil
    }
    await realtime.sendQueued(ReadMessagesTransaction(peerId: peer, maxId: nil))
    #expect(await eventually { await server.count(of: .getChat) == 1 })
    await realtime.prepareForTermination()

    let queue = try Self.database()
    try await queue.write { db in
      try Dialog.get(peerId: .thread(id: 7)).updateAll(db, Column("unreadMark").set(to: false))
      let read = try Self.prepared(isRecheck: true, db)
      var answer = Self.answer(seq: 4)
      answer.dialog.unreadMark = true
      try GetChatTransaction.apply(answer, context: read.context, isRecheck: true, db: db)
      #expect(try Dialog.get(peerId: .thread(id: 7)).fetchOne(db)?.unreadMark == true)
    }
  }

  @Test("a choice made while the recheck is on its way is not undone")
  func newerChoice() throws {
    let queue = try Self.database()
    try queue.write { db in
      let read = try Self.prepared(isRecheck: true, db)
      var dialog = try #require(try Dialog.get(peerId: .thread(id: 7)).fetchOne(db))
      dialog.notificationSettings = .with { $0.mode = .mentions }
      try dialog.save(db)
      #expect(throws: HistoryPageAdmissionError.stale) {
        try GetChatTransaction.apply(Self.answer(seq: 4), context: read.context, isRecheck: true, db: db)
      }
      #expect(try Dialog.get(peerId: .thread(id: 7)).fetchOne(db)?.notificationSettings?.mode == .mentions)
    }
  }

  @Test("someone removed while the recheck is on its way does not come back")
  func newerRemoval() async throws {
    let (chatId, users): (Int64, [Int64]) = (912_005, [912_101, 912_102, 912_103])
    let database = AppDatabase.shared.dbWriter
    try await database.write { db in
      try Chat(id: chatId, date: Date(), type: .thread, title: nil, spaceId: nil).insert(db)
      for id in users {
        try User(id: id, email: nil, firstName: "User").insert(db)
        try ChatParticipant(chatId: chatId, userId: id, date: Date()).insert(db)
      }
    }
    let members = { @Sendable () async -> [Int64] in
      (try? await database.read { db in
        try ChatParticipant.filter(ChatParticipant.Columns.chatId == chatId).fetchAll(db).map(\.userId).sorted()
      }) ?? []
    }
    let asked = Asked()
    let (server, realtime) = Self.client { call in
      switch call.method {
      case .removeChatParticipant: return .error(.with { $0.code = 400; $0.errorCode = .badRequest })
      case .getChatParticipants:
        // The first answer was made before the second person was removed.
        let isFirst = await asked.isFirst()
        if isFirst {
          _ = try? await database.write { db in
            try ChatParticipant.filter(ChatParticipant.Columns.chatId == chatId)
              .filter(ChatParticipant.Columns.userId == users[1]).deleteAll(db)
          }
        }
        return .result(.getChatParticipants(.with {
          $0.participants = (isFirst ? users : [users[0], users[2]]).map { id in .with { $0.userID = id; $0.date = 1 } }
        }))
      default: return nil
      }
    }
    await realtime.sendQueued(RemoveChatParticipantTransaction(chatID: chatId, userID: users[0]))
    #expect(await eventually { await server.count(of: .getChatParticipants) == 2 })
    #expect(await eventually { await members() == [users[0], users[2]] })
    await realtime.prepareForTermination()
  }

  private actor Asked {
    private var count = 0
    func isFirst() -> Bool {
      count += 1
      return count == 1
    }
  }

  // MARK: - Helpers

  private static func client(
    saved record: TransactionWrapper? = nil, _ handler: @escaping TestServer.Handler
  ) -> (TestServer, RealtimeV2) {
    let (auth, store) = (Auth.mocked(authenticated: true), TestStore(lastSyncDate: 1_799_999_000))
    let server = TestServer(handler: handler)
    let realtime = RealtimeV2(
      transport: server, auth: auth.handle, applyUpdates: store, syncStorage: store,
      persistenceHandler: SavedRecords(record), watchesDevice: false
    )
    return (server, realtime)
  }

  /// A thread as this device shows it after changes the server does not have, at update 4.
  private static func database() throws -> DatabaseQueue {
    let queue = try DatabaseQueue(configuration: AppDatabase.makeConfiguration(passphrase: "123"))
    _ = try AppDatabase(queue)
    try queue.write { db in
      try Space(id: 5, name: "Space", date: Date()).insert(db)
      var chat = Chat(id: 7, date: Date(), type: .thread, title: "Local", spaceId: 5)
      chat.isPublic = true
      chat.emoji = "🚲"
      chat.autoDeletePeriod = 60
      try chat.insert(db)
      var dialog = Dialog(optimisticForChat: chat)
      dialog.open = true
      dialog.order = "a"
      dialog.pinned = true
      dialog.unreadMark = true
      dialog.chatListHidden = nil
      dialog.followMode = .following
      dialog.notificationSettings = .with { $0.mode = .none }
      try dialog.insert(db)
      try PinnedMessage.pin(db, chatId: 7, messageId: 3)
      try DbBucketState(bucketType: 1, entityId: -7, date: 1, seq: 4).insert(db)
    }
    return queue
  }

  private static func prepared(isRecheck: Bool, _ db: Database) throws -> GetChatTransaction {
    var read = GetChatTransaction(peer: .thread(id: 7))
    if isRecheck { read = read.asRecheck }
    read.context.admissionToken = try GetChatTransaction.captureAdmission(db, peer: .thread(id: 7))
    read.context.dialog = try GetChatTransaction.dialogToRecheck(db, peer: .thread(id: 7))
    return read
  }

  private static func answer(seq: Int32) -> InlineProtocol.GetChatResult {
    .with {
      $0.chat.id = 7
      $0.chat.seq = seq
      $0.chat.date = 1
      $0.chat.isPublic = false
      $0.chat.peerID.chat.chatID = 7
      $0.dialog.peer.chat.chatID = 7
      $0.dialog.chatID = 7
      $0.dialog.open = false
      $0.dialog.pinned = false
      $0.dialog.unreadMark = false
      $0.dialog.sidebarVisible = false
    }
  }
}

private actor SavedRecords: TransactionPersistenceHandler {
  private var saved: [TransactionId: TransactionWrapper] = [:]

  init(_ record: TransactionWrapper?) {
    if let record { saved[record.id] = record }
  }

  func saveTransaction(_ record: TransactionWrapper, for _: TransactionOwner) { saved[record.id] = record }
  func deleteTransaction(_ id: TransactionId, for _: TransactionOwner) { saved[id] = nil }
  func loadTransactions(for _: TransactionOwner) -> [TransactionWrapper] { Array(saved.values) }
  func deleteAllTransactions(for _: TransactionOwner) { saved.removeAll() }
}
