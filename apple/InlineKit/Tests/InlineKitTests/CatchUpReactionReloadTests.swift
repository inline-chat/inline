import Foundation
import GRDB
import InlineProtocol
import os
import RealtimeV2
import Testing

@testable import InlineKit

@Suite("Catch-up reactions reload once")
struct CatchUpReactionReloadTests {
  private let chatID: Int64 = 701

  @Test("catch-up reactions add their chat to the coalesced reload")
  func catchUpReactionsJoinReloadPeers() async throws {
    let (queue, engine, recorder) = try makeEngine()
    try await seed(queue)

    let result = await engine.applyBatch(
      updates: [
        reactionUpdate(seq: 1, messageID: 1, emoji: "👍"),
        reactionUpdate(seq: 2, messageID: 2, emoji: "🔥"),
        deleteReactionUpdate(seq: 3, messageID: 1, emoji: "👍"),
      ],
      source: .syncCatchup,
      bucketCommit: UpdateBucketCommit(
        key: .chat(peer: .with { $0.chat.chatID = chatID }),
        state: BucketState(date: 12, seq: 3)
      )
    )

    #expect(result.succeeded)
    #expect(recorder.batches == [[.thread(id: chatID)]])
    try await queue.read { db in
      let emojis = try Reaction.filter(Column("chatId") == chatID).fetchAll(db).map(\.emoji)
      #expect(emojis == ["🔥"])
    }
  }

  @Test("live reactions publish at once and add no catch-up reload")
  func liveReactionsDoNotReload() async throws {
    let (queue, engine, recorder) = try makeEngine()
    try await seed(queue)

    let result = await engine.applyBatch(
      updates: [reactionUpdate(seq: 1, messageID: 1, emoji: "👍")],
      source: .realtime
    )

    #expect(result.succeeded)
    #expect(recorder.batches.isEmpty)
  }

  @Test("the reducers report the message's peer only when the message is stored")
  func reducersReturnPeer() throws {
    let queue = try DatabaseQueue(configuration: AppDatabase.makeConfiguration(passphrase: "123"))
    _ = try AppDatabase(queue)
    try queue.write { db in
      try seedRows(db)
      var stored = InlineProtocol.UpdateReaction()
      stored.reaction = reaction(messageID: 1, emoji: "👍")
      #expect(try stored.apply(db, publishChanges: false) == .thread(id: chatID))

      var missing = InlineProtocol.UpdateReaction()
      missing.reaction = reaction(messageID: 99, emoji: "👍")
      #expect(try missing.apply(db, publishChanges: false) == nil)

      var delete = InlineProtocol.UpdateDeleteReaction()
      delete.chatID = chatID
      delete.messageID = 1
      delete.emoji = "👍"
      delete.userID = 1
      #expect(try delete.apply(db, publishChanges: false) == .thread(id: chatID))
    }
  }

  // MARK: - Helpers

  private func makeEngine() throws -> (DatabaseQueue, UpdatesEngine, ReloadBatchRecorder) {
    let queue = try DatabaseQueue(configuration: AppDatabase.makeConfiguration(passphrase: "123"))
    let database = try AppDatabase(queue)
    let recorder = ReloadBatchRecorder()
    let engine = UpdatesEngine(
      database: database,
      authenticatedUserID: { 1 },
      applyDeferredEffects: { _ in },
      enqueueCatchUpReloads: { recorder.record($0) }
    )
    return (queue, engine, recorder)
  }

  private func seed(_ queue: DatabaseQueue) async throws {
    try await queue.write { db in try seedRows(db) }
  }

  private func seedRows(_ db: Database) throws {
    try User(id: 1, email: "me@example.com", firstName: "Me").insert(db)
    try Chat(id: chatID, date: Date(timeIntervalSince1970: 1), type: .thread, title: "Chat", spaceId: nil)
      .insert(db)
    for messageID in Int64(1) ... 2 {
      var message = Message(
        messageId: messageID,
        fromId: 1,
        date: Date(timeIntervalSince1970: TimeInterval(messageID)),
        text: "Message \(messageID)",
        peerUserId: nil,
        peerThreadId: chatID,
        chatId: chatID
      )
      try message.saveMessage(db)
    }
  }

  private func reaction(messageID: Int64, emoji: String) -> InlineProtocol.Reaction {
    .with {
      $0.chatID = chatID
      $0.messageID = messageID
      $0.userID = 1
      $0.emoji = emoji
      $0.date = 10
    }
  }

  private func reactionUpdate(seq: Int32, messageID: Int64, emoji: String) -> InlineProtocol.Update {
    .with {
      $0.seq = seq
      $0.date = 10
      $0.update = .updateReaction(.with { $0.reaction = reaction(messageID: messageID, emoji: emoji) })
    }
  }

  private func deleteReactionUpdate(seq: Int32, messageID: Int64, emoji: String) -> InlineProtocol.Update {
    .with {
      $0.seq = seq
      $0.date = 11
      $0.update = .deleteReaction(.with {
        $0.chatID = chatID
        $0.messageID = messageID
        $0.emoji = emoji
        $0.userID = 1
      })
    }
  }
}

private final class ReloadBatchRecorder: Sendable {
  private let state = OSAllocatedUnfairLock<[Set<InlineKit.Peer>]>(initialState: [])

  func record(_ peers: Set<InlineKit.Peer>) {
    state.withLock { $0.append(peers) }
  }

  var batches: [Set<InlineKit.Peer>] {
    state.withLock { $0 }
  }
}
