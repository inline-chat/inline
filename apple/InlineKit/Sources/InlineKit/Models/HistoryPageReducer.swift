import GRDB
import InlineProtocol

/// Runs exclusively inside one writer transaction. A failed row or reference
/// rolls back both canonical data and every hole operation.
enum HistoryPageReducer {
  static func validateMessages(
    _ messages: [InlineProtocol.Message], chatId: Int64, peer: Peer,
    scope: MessageHistoryScope = .timeline, descending: Bool = true
  ) throws {
    var seen: Set<Int64> = []
    var previous = MessageHistoryHole.positiveMessageIDMax + 1
    for message in messages {
      guard 1 ... MessageHistoryHole.positiveMessageIDMax ~= message.id else { throw HistoryPageAdmissionError.rejected("message id") }
      guard message.chatID == chatId else { throw HistoryPageAdmissionError.rejected("chat id") }
      guard message.fromID > 0 else { throw HistoryPageAdmissionError.rejected("sender id") }
      guard seen.insert(message.id).inserted else { throw HistoryPageAdmissionError.rejected("duplicate message") }
      guard !descending || message.id < previous else { throw HistoryPageAdmissionError.rejected("message order") }
      switch (peer, message.peerID.type) {
        case let (.thread(id), .chat(value)) where value.chatID == id: break
        case let (.user(id), .user(value)) where value.userID == id: break
        default: throw HistoryPageAdmissionError.rejected("peer")
      }
      if message.hasMedia {
        switch message.media.media {
          case let .photo(value):
            guard value.hasPhoto, value.photo.id > 0 else { throw HistoryPageAdmissionError.rejected("photo id") }
          case let .video(value):
            guard value.hasVideo, value.video.id > 0 else { throw HistoryPageAdmissionError.rejected("video id") }
            if value.video.hasPhoto, value.video.photo.id <= 0 {
              throw HistoryPageAdmissionError.rejected("video thumbnail id")
            }
          case let .document(value):
            guard value.hasDocument, value.document.id > 0 else { throw HistoryPageAdmissionError.rejected("document id") }
            if value.document.hasPhoto, value.document.photo.id <= 0 {
              throw HistoryPageAdmissionError.rejected("document thumbnail id")
            }
          case let .voice(value):
            guard value.hasVoice, value.voice.id > 0 else { throw HistoryPageAdmissionError.rejected("voice id") }
          case .nudge: break
          case nil: throw HistoryPageAdmissionError.rejected("unknown media kind")
        }
      }
      var attachmentIDs: Set<Int64> = []
      for attachment in message.attachments.attachments {
        guard attachment.id > 0,
              attachmentIDs.insert(attachment.id).inserted else { throw HistoryPageAdmissionError.rejected("attachment id") }
        switch attachment.attachment {
          case let .externalTask(task):
            guard task.id > 0 else { throw HistoryPageAdmissionError.rejected("task id") }
          case let .urlPreview(preview):
            guard preview.id > 0 else { throw HistoryPageAdmissionError.rejected("link preview id") }
          case nil: throw HistoryPageAdmissionError.rejected("unknown attachment kind")
        }
      }
      if scope != .timeline {
        guard !MessageResourceFlags.classify(message).intersection(scope.resourceMask).isEmpty
        else { throw HistoryPageAdmissionError.rejected("resource scope") }
      }
      previous = message.id
    }
  }

  @discardableResult
  static func save(
    _ messages: [InlineProtocol.Message], db: Database
  ) throws -> [Message] {
    let saved = try messages.map {
      try Message.save(db, protocolMessage: $0, materializeMissingReferences: true, authoritativeSnapshot: true)
    }
    let byChat = Dictionary(grouping: zip(saved, messages), by: { $0.0.chatId })
    for (chatId, pairs) in byChat {
      try ChatActivityItem.insertFromHistory(db, chatId: chatId, messages: pairs.map(\.1))
    }
    return saved
  }

  static func admitCoverage(
    _ ranges: [ClosedRange<Int64>], messages: [InlineProtocol.Message],
    chatId: Int64, scope: MessageHistoryScope,
    token: HistoryPageAdmissionToken, db: Database
  ) throws {
    let returned = Set(messages.map(\.id))
    let finiteUpper = max(token.knownMaxMessageId, returned.max() ?? 0)
    var changedMembership = false
    for range in ranges {
      let upper = min(range.upperBound, finiteUpper)
      if range.lowerBound <= upper {
        let rows = try Row.fetchAll(
          db,
          sql: "SELECT messageId, resourceFlags, status FROM message WHERE chatId = ? AND messageId BETWEEN ? AND ?",
          arguments: [chatId, range.lowerBound, upper]
        )
        var deleted: [Int64] = []
        for row in rows {
          let id: Int64 = row["messageId"]
          guard !returned.contains(id) else { continue }
          let status: Int64? = row["status"]
          guard status == nil || status == MessageSendingStatus.sent.rawValue else { continue }
          if scope == .timeline {
            deleted.append(id)
          } else {
            let flags: Int64 = row["resourceFlags"]
            let replacement = flags & ~scope.resourceMask.rawValue
            if replacement != flags {
              try db.execute(
                sql: "UPDATE message SET resourceFlags = ? WHERE chatId = ? AND messageId = ?",
                arguments: [replacement, chatId, id]
              )
              changedMembership = true
            }
          }
        }
        if !deleted.isEmpty {
          try Message.deleteMessages(db, messageIds: deleted, chatId: chatId)
          changedMembership = true
        }
      }
      if scope == .timeline {
        try MessageHistoryCoverageStore.subtractAll(
          db,
          chatId: chatId,
          lowerId: range.lowerBound,
          upperId: range.upperBound
        )
      } else {
        try MessageHistoryCoverageStore.subtract(
          db,
          chatId: chatId,
          scope: scope,
          lowerId: range.lowerBound,
          upperId: range.upperBound
        )
      }
    }
    if changedMembership {
      try HistoryPageAdmissionToken.advanceRevision(db, chatId: chatId)
    }
  }

  /// Exact-ID lookup has authority only over its requested coordinates. It
  /// never fills a numeric interval, including the spaces between these IDs.
  static func reconcileExactAbsences(
    requested: Set<Int64>, returned: Set<Int64>, chatId: Int64,
    token: HistoryPageAdmissionToken, db: Database
  ) throws {
    let absent = requested.subtracting(returned).filter { $0 <= token.knownMaxMessageId }
    guard !absent.isEmpty else { return }
    let confirmed = try Message.filter(Message.Columns.chatId == chatId)
      .filter(absent.contains(Message.Columns.messageId))
      .filter(sql: "status IS NULL OR status = 1")
      .select(Message.Columns.messageId).asRequest(of: Int64.self).fetchAll(db)
    if !confirmed.isEmpty {
      try Message.deleteMessages(db, messageIds: confirmed, chatId: chatId)
    }
  }
}
