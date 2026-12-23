@testable import Auth
import Foundation
import GRDB
@testable import InlineKit
import InlineProtocol
import RealtimeV2
import Testing

/// The unread count through the shipping apply layer, one step at a time: what each update, page and
/// snapshot does to a stored count. `SyncModelTests` runs the same rules under random schedules, and
/// `UnreadStateTests` holds the rules on their own.
@Suite("Unread count")
struct UnreadCountTests {
  // MARK: - A message counts itself once

  @Test("a chat opened by its first unread message counts that message once")
  func chatOpenedByItsFirstUnreadMessage() async throws {
    let world = try UnreadWorld()
    try await world.seed(cursor: 5, readThrough: 20, count: 0)

    // The server opens the chat after storing the message, so the dialog already counts it.
    await world.applyLive(world.chatOpen(sequence: 6, lastMessageID: 21, readThrough: 20, count: 1))
    await world.applyLive(world.newMessage(21), sequence: 6)

    #expect(try await world.count() == 1)
  }

  @Test("a new chat's first message counts once, whichever arrives first", arguments: [true, false])
  func newChatFirstMessage(chatOpenFirst: Bool) async throws {
    let world = try UnreadWorld()
    let open = world.chatOpen(sequence: 1, lastMessageID: 1, readThrough: nil, count: 1)
    if chatOpenFirst { await world.applyLive(open) }
    await world.applyLive(world.newMessage(1), sequence: 1)
    if !chatOpenFirst { await world.applyLive(open) }

    #expect(try await world.count() == 1)
  }

  @Test("a message a history page stored first still counts when its update arrives")
  func messageStoredByHistoryFirst() async throws {
    let world = try UnreadWorld()
    try await world.seed(cursor: 5, readThrough: 20, count: 0)
    try await world.store([21])

    await world.applyLive(world.newMessage(21), sequence: 6)

    #expect(try await world.count() == 1)
  }

  @Test("a page that ends behind its count adds its own messages")
  func pageBehindItsCount() async throws {
    let world = try UnreadWorld()
    try await world.seed(cursor: 5, readThrough: 20, count: 2)

    // Three unread on the server, one of which this page does not cover.
    await world.applyPage(
      [world.newMessage(21), world.newMessage(22)], from: 5,
      sidecars: world.sidecars(sequence: 8, readThrough: 20, count: 5)
    )
    #expect(try await world.count() == 4)

    await world.applyLive(world.newMessage(23), sequence: 8)
    #expect(try await world.count() == 5)
  }

  @Test("a page that ends at its count takes the count")
  func pageAtItsCount() async throws {
    let world = try UnreadWorld()
    try await world.seed(cursor: 5, readThrough: 20, count: 2)
    await world.applyPage(
      [world.newMessage(21), world.newMessage(22)], from: 5,
      sidecars: world.sidecars(sequence: 7, readThrough: 20, count: 3)
    )
    #expect(try await world.count() == 3)
  }

  // MARK: - A server dialog replaces the count only at the same point of the chat

  @Test("a dialog in another answer does not count a message that is still on its way")
  func dialogAheadOfTheChat() async throws {
    let world = try UnreadWorld()
    try await world.seed(cursor: 5, readThrough: 20, count: 0)
    try await world.write { db in
      _ = try world.dialog(readThrough: 20, count: 1).saveFull(db)
    }
    await world.applyLive(world.newMessage(21), sequence: 6)

    #expect(try await world.count() == 1)
  }

  @Test("a chat repair takes the count that came with its snapshot")
  func chatRepairTakesItsCount() async throws {
    let world = try UnreadWorld()
    try await world.seed(cursor: 5, readThrough: 20, count: 9)
    await world.repair(sequence: 400, lastMessageID: 300, readThrough: 20, count: 120)
    #expect(try await world.count() == 120)
  }

  // MARK: - Removed messages

  @Test("a deleted unread message lowers the count, and a read or quiet one does not")
  func deletedMessages() async throws {
    let world = try UnreadWorld()
    try await world.seed(cursor: 5, readThrough: 20, count: 0)
    try await world.store([19, 20])
    await world.applyLive(world.newMessage(21), sequence: 6)
    await world.applyLive(world.newMessage(22), sequence: 7)
    await world.applyLive(world.newMessage(23, quiet: true), sequence: 8)
    #expect(try await world.count() == 2)

    await world.applyLive(world.delete([20, 22, 23]), sequence: 9)
    #expect(try await world.count() == 1)
    // The same deletion again, as a direct answer and its replay deliver it.
    await world.applyLive(world.delete([22]), sequence: 10)
    #expect(try await world.count() == 1)
  }

  @Test("clearing old messages keeps the unread ones that are not stored here")
  func clearedHistoryKeepsUnstoredUnread() async throws {
    let world = try UnreadWorld()
    // Ten unread, three of them stored: two old, one recent.
    try await world.seed(cursor: 5, readThrough: 20, count: 10)
    try await world.store([28, 29], date: 100)
    try await world.store([30], date: 300)

    await world.applyLive(world.clearHistory(before: 200), sequence: 6)
    #expect(try await world.count() == 8)
  }

  @Test("clearing everything leaves nothing unread")
  func clearedEverything() async throws {
    let world = try UnreadWorld()
    try await world.seed(cursor: 5, readThrough: 20, count: 10)
    try await world.store([30])
    await world.applyLive(world.clearHistory(before: nil), sequence: 6)
    #expect(try await world.count() == 0)
    #expect(await world.questions.asked == 0)
  }

  // MARK: - Asking the server

  @Test("deleting a message that is not stored here asks for the count, when unread ones are missing here")
  func deletedUnstoredMessage() async throws {
    let world = try UnreadWorld()
    try await world.seed(cursor: 5, readThrough: 20, count: 5)
    try await world.store([24, 25])
    await world.applyLive(world.delete([22]), sequence: 6)
    #expect(await world.questions.asked == 1)
  }

  @Test("deleting a message this device never had asks nothing, when its rows add up to the count")
  func deletedMessageNeverSeen() async throws {
    let world = try UnreadWorld()
    try await world.seed(cursor: 5, readThrough: 20, count: 0)
    await world.applyLive(world.newMessage(21), sequence: 6)
    await world.applyLive(world.delete([22]), sequence: 7)
    #expect(try await world.count() == 1)
    #expect(await world.questions.asked == 0)
  }

  @Test("a read on another device counts the messages stored here after it")
  func readElsewhereWithEveryMessage() async throws {
    let world = try UnreadWorld()
    try await world.seed(cursor: 5, readThrough: 20, count: 0)
    for id in 21 ... 23 { await world.applyLive(world.newMessage(Int64(id)), sequence: Int64(id) - 15) }

    // The server counts two: one more is on its way here.
    await world.applyLive(world.readElsewhere(through: 22, count: 2))
    #expect(try await world.count() == 1)
    await world.applyLive(world.newMessage(24), sequence: 9)
    #expect(try await world.count() == 2)
    #expect(await world.questions.asked == 0)
  }

  @Test("a read on another device takes its count and asks for a newer one, when messages are missing here")
  func readElsewhereAcrossAGap() async throws {
    let world = try UnreadWorld()
    try await world.seed(cursor: 5, readThrough: 20, count: 9)
    try await world.store([40])
    try await world.write { db in try db.execute(sql: "UPDATE chat SET lastMsgId = 40") }

    await world.applyLive(world.readElsewhere(through: 30, count: 6))
    #expect(try await world.count() == 6)
    #expect(await world.questions.asked == 1)

    // The answer is taken at this device's point of the chat, and not at another.
    try await world.answer(sequence: 5, readThrough: 30, count: 4)
    #expect(try await world.count() == 4)
    await #expect(throws: HistoryPageAdmissionError.self) {
      try await world.answer(sequence: 6, readThrough: 30, count: 5)
    }
    #expect(try await world.count() == 4)
  }

  @Test("a snapshot that read further asks for the count, only when messages are missing here", arguments: [true, false])
  func readFurtherBySnapshot(hasEveryMessage: Bool) async throws {
    let world = try UnreadWorld()
    // Five unread after 20. The snapshot read through 22 and counts three after it.
    try await world.seed(cursor: 5, readThrough: 20, count: 5)
    try await world.store(hasEveryMessage ? [21, 22, 23, 24, 25] : [21, 25])
    try await world.write { db in
      let existing = try #require(try InlineKit.Dialog.get(peerId: world.peer).fetchOne(db))
      var merged = InlineKit.Dialog(from: world.dialog(readThrough: 22, count: 3))
      let asks = try merged.mergeReadState(db, over: existing, serverCount: 3, countPoint: .other)
      #expect(merged.readInboxMaxId == 22)
      #expect(merged.unreadCount == 3)
      #expect(asks == !hasEveryMessage)
    }
  }

  @Test("a chat's first page asks for the count when it brought fewer messages than the server counts")
  func firstPageShortOfItsCount() async throws {
    for (serverCount, questions) in [(Int32(2), 0), (5, 1)] {
      let world = try UnreadWorld()
      await world.applyLive(world.chatOpen(sequence: 2, lastMessageID: 2, readThrough: nil, count: serverCount))
      await world.applyPage([world.newMessage(1), world.newMessage(2)], from: 0)
      #expect(try await world.count() == 2)
      #expect(await world.questions.asked == questions)
    }
  }

  @Test("a page that brings the count leaves nothing to ask")
  func pageSettlesItsCount() async throws {
    let world = try UnreadWorld()
    try await world.seed(cursor: 5, readThrough: 20, count: 5)
    try await world.store([24, 25])
    await world.applyPage(
      [world.delete([22])], from: 5, sidecars: world.sidecars(sequence: 6, readThrough: 20, count: 4)
    )
    #expect(try await world.count() == 4)
    #expect(await world.questions.asked == 0)
  }
}

/// The unread counts the apply layer leaves for the server to settle.
actor UnreadQuestions {
  private(set) var asked = 0

  func record(_ effects: [DeferredUpdateEffect]) {
    for case .checkUnreadCount in effects { asked += 1 }
  }
}

/// One chat on one device, driven the way `Sync` drives the apply layer.
struct UnreadWorld: Sendable {
  static let chatID: Int64 = 7
  static let senderID: Int64 = 99
  private static let account = AuthAccountMutationToken(generation: 1, userID: 42)

  let queue: DatabaseQueue
  let engine: UpdatesEngine
  let questions = UnreadQuestions()

  init() throws {
    let questions = questions
    queue = try DatabaseQueue(configuration: AppDatabase.makeConfiguration(passphrase: "123"))
    engine = try UpdatesEngine(
      database: AppDatabase(queue),
      authenticatedUserID: { Self.account.userID },
      validateAccountMutation: { _ in },
      applyDeferredEffects: { await questions.record($0) },
      enqueueCatchUpReloads: { _ in }
    )
    try queue.write { db in
      for id in [42, Self.senderID] { try User(id: id, email: nil, firstName: "User \(id)").insert(db) }
    }
  }

  var peer: InlineKit.Peer { .thread(id: Self.chatID) }
  private var protoPeer: InlineProtocol.Peer { .with { $0.chat.chatID = Self.chatID } }

  func write(_ body: @escaping @Sendable (Database) throws -> Void) async throws {
    try await queue.write(body)
  }

  /// A chat this device has applied through `cursor`.
  func seed(cursor: Int64, readThrough: Int64, count: Int32) async throws {
    try await write { db in
      try Chat(
        id: Self.chatID, date: Date(timeIntervalSince1970: 1), type: .thread, title: "Chat", spaceId: nil
      ).insert(db)
      try dialog(readThrough: readThrough, count: count).saveFull(db)
      _ = try GRDBSyncStorage.advanceBucketState(
        for: .chat(peer: protoPeer), state: BucketState(date: 1, seq: cursor), in: db
      )
    }
  }

  /// Rows that arrive without an update, as a history page stores them.
  func store(_ ids: [Int64], date: Int64 = 2) async throws {
    try await write { db in
      for id in ids {
        var row = message(id)
        row.date = date
        _ = try InlineKit.Message.save(db, protocolMessage: row, publishChanges: false)
      }
    }
  }

  func count() async throws -> Int? {
    try await queue.read { db in try InlineKit.Dialog.get(peerId: peer).fetchOne(db)?.unreadCount }
  }

  // MARK: Applying

  /// A pushed update: with a sequence it commits the chat's cursor, as `Sync` drains live updates.
  func applyLive(_ update: InlineProtocol.Update, sequence: Int64? = nil) async {
    var update = update
    guard let sequence else {
      _ = await engine.applyBatch(updates: [update], source: .realtime)
      return
    }
    update.seq = Int32(sequence)
    let result = await engine.applyBatch(
      updates: [update], source: .realtime, bucketCommit: commit(from: sequence - 1, to: sequence)
    )
    #expect(result.succeeded)
  }

  /// A catch-up page of consecutive updates after `start`.
  func applyPage(
    _ updates: [InlineProtocol.Update], from start: Int64, sidecars: InlineProtocol.UpdateSidecars? = nil
  ) async {
    var updates = updates
    for index in updates.indices { updates[index].seq = Int32(start) + Int32(index) + 1 }
    let result = await engine.applyBatch(
      updates: updates, source: .syncCatchup, sidecars: sidecars,
      bucketCommit: commit(from: start, to: start + Int64(updates.count))
    )
    #expect(result.succeeded)
  }

  func repair(sequence: Int32, lastMessageID: Int64, readThrough: Int64, count: Int32) async {
    let state = await engine.applyChatRepair(ChatRepairSnapshot(
      peer: protoPeer,
      chat: .with {
        $0.chat = chat(sequence: sequence, lastMessageID: lastMessageID)
        $0.dialog = dialog(readThrough: readThrough, count: count)
        $0.messages = [message(lastMessageID)]
      },
      pinnedMessages: [],
      targetState: BucketState(date: 5, seq: Int64(sequence)),
      mutationToken: Self.account,
      reason: "unread-count-test"
    ))
    #expect(state?.seq == Int64(sequence))
  }

  /// The server's answer to `getChat`.
  func answer(sequence: Int32, readThrough: Int64, count: Int32) async throws {
    let response = InlineProtocol.GetChatResult.with {
      $0.chat = chat(sequence: sequence, lastMessageID: nil)
      $0.dialog = dialog(readThrough: readThrough, count: count)
    }
    try await write { db in
      let admission = try GetChatTransaction.captureAdmission(db, peer: peer)
      try GetChatTransaction.apply(response, context: .init(peer: peer, admissionToken: admission), db: db)
    }
  }

  /// A page without a date keeps the stored one, so every state here has the same date.
  private func commit(from start: Int64, to end: Int64) -> UpdateBucketCommit {
    let date: Int64 = start == 0 ? 0 : 1
    return UpdateBucketCommit(
      key: .chat(peer: protoPeer), state: BucketState(date: 1, seq: end),
      expectedStartState: BucketState(date: date, seq: start)
    )
  }

  // MARK: Updates

  func newMessage(_ id: Int64, quiet: Bool = false) -> InlineProtocol.Update {
    .with {
      $0.update = .newMessage(.with {
        $0.message = message(id)
        if quiet { $0.message.countsAsUnread = false }
      })
    }
  }

  func delete(_ ids: [Int64]) -> InlineProtocol.Update {
    .with {
      $0.update = .deleteMessages(.with {
        $0.peerID = protoPeer
        $0.messageIds = ids
      })
    }
  }

  func clearHistory(before date: Int64?) -> InlineProtocol.Update {
    .with {
      $0.update = .clearChatHistory_p(.with {
        $0.peerID = protoPeer
        if let date { $0.beforeDate = date }
      })
    }
  }

  func readElsewhere(through id: Int64, count: Int32) -> InlineProtocol.Update {
    .with {
      $0.update = .updateReadMaxID(.with {
        $0.peerID = protoPeer
        $0.readMaxID = id
        $0.unreadCount = count
      })
    }
  }

  func chatOpen(sequence: Int32, lastMessageID: Int64, readThrough: Int64?, count: Int32) -> InlineProtocol.Update {
    .with {
      $0.update = .chatOpen(.with {
        $0.chat = chat(sequence: sequence, lastMessageID: lastMessageID)
        $0.dialog = dialog(readThrough: readThrough, count: count)
        $0.dialog.open = true
      })
    }
  }

  func sidecars(sequence: Int32, readThrough: Int64, count: Int32) -> InlineProtocol.UpdateSidecars {
    .with {
      $0.chats = [chat(sequence: sequence, lastMessageID: nil)]
      $0.dialogs = [dialog(readThrough: readThrough, count: count)]
    }
  }

  func dialog(readThrough: Int64?, count: Int32) -> InlineProtocol.Dialog {
    .with {
      $0.peer = protoPeer
      $0.chatID = Self.chatID
      $0.archived = false
      $0.pinned = false
      $0.unreadCount = count
      if let readThrough { $0.readMaxID = readThrough }
    }
  }

  private func chat(sequence: Int32, lastMessageID: Int64?) -> InlineProtocol.Chat {
    .with {
      $0.id = Self.chatID
      $0.peerID = protoPeer
      $0.title = "Chat"
      $0.date = 1
      $0.seq = sequence
      if let lastMessageID { $0.lastMsgID = lastMessageID }
    }
  }

  private func message(_ id: Int64) -> InlineProtocol.Message {
    .with {
      $0.id = id
      $0.chatID = Self.chatID
      $0.peerID = protoPeer
      $0.fromID = Self.senderID
      $0.date = 2
      $0.out = false
      $0.message = "message \(id)"
    }
  }
}
