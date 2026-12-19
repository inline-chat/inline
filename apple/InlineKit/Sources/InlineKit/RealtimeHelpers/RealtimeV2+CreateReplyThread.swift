import Foundation
import GRDB
import Logger
import RealtimeV2

public extension RealtimeV2 {
  /// Returns `parentMessageId`'s reply thread as soon as it exists locally, so it can be opened
  /// right away: the one already stored, or a new one created under a cached reserved id.
  ///
  /// Returns nil when no reservation is cached or local admission fails; callers then
  /// create the thread directly. Falling back is safe here, unlike top-level creation:
  /// the server returns the one existing reply thread for a parent message.
  func createReplyThreadLocally(parentChatId: Int64, parentMessageId: Int64) async -> Int64? {
    guard parentChatId > 0, parentMessageId > 0 else { return nil }

    // The parent message learns of its thread from a later update, so a thread opened again
    // before then would otherwise be created twice.
    if let existing = try? await AppDatabase.shared.reader.read({ db in
      try Chat.replyThread(db, parentChatId: parentChatId, parentMessageId: parentMessageId)
    }) {
      // The app may have been killed after storing the thread but before queueing its creation.
      // Creating another takes over what that one holds.
      let isUsable = if existing.createState == nil {
        true
      } else {
        await hasTransaction(where: {
          ($0.transaction as? CreateSubthreadTransaction)?.context.reservedChatId == existing.id
        })
      }
      if isUsable { return existing.id }
    }

    guard let reservedChatId = await ReservedChatIDPool.shared.consumeCached(realtimeV2: self)
    else { return nil }

    let transaction = CreateSubthreadTransaction.createSubthread(
      parentChatId: parentChatId,
      parentMessageId: parentMessageId,
      reservedChatId: reservedChatId
    )
    guard await sendQueuedIfAccepted(transaction) != nil else {
      Log.scoped("RealtimeV2.CreateReplyThread").warning("Queued reply-thread creation was not admitted")
      return nil
    }
    return reservedChatId
  }
}

extension Chat {
  /// The message's reply thread, if it is stored locally and its creation hasn't failed.
  static func replyThread(_ db: Database, parentChatId: Int64, parentMessageId: Int64) throws -> Chat? {
    try Chat
      .filter(Columns.parentChatId == parentChatId && Columns.parentMessageId == parentMessageId)
      .filter(Columns.createState == nil || Columns.createState == ChatCreateState.pending.rawValue)
      // A confirmed thread wins over a pending one that will redirect to it.
      .order(Columns.createState)
      .fetchOne(db)
  }
}
