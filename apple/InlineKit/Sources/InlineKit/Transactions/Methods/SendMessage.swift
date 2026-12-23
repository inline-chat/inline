import Auth
import Foundation
import GRDB
import InlineProtocol
import Logger
import RealtimeV2

#if os(iOS)
import UIKit
#endif

public struct SendMessageAttachment: Codable, Sendable {
  let media: FileMediaItem

  // internal state
  fileprivate var uploaded: Bool = false
  fileprivate var randomId: Int64?
}

/// Resends using the original media rows so durable uploads reconcile their
/// existing client identity after a lost response or processing timeout.
@MainActor
public enum FailedMessageResender {
  private static var activeMessages: Set<String> = []

  public static func mediaItems(for message: FullMessage) -> [FileMediaItem] {
    // A sticker is sent by its ID; the photo it arrives with is the server's. So is a GIF and its video.
    guard message.message.sticker == nil, message.message.unsentGifID == nil else { return [] }
    var items: [FileMediaItem] = []
    if let photo = message.photoInfo { items.append(.photo(photo)) }
    if let video = message.videoInfo { items.append(.video(video)) }
    if let document = message.documentInfo { items.append(.document(document)) }
    if let voice = message.message.voiceContent { items.append(.voice(voice)) }
    return items
  }

  public static func resend(_ fullMessage: FullMessage) async throws {
    try await resend(
      fullMessage, database: .shared, auth: Auth.shared.handle,
      resume: { Transactions.shared.resumeRecovered(transaction: .sendMessage($0)) }
    ) {
      Transactions.shared.mutate(transaction: .sendMessage($0))
    }
  }

  static func resend(
    _ fullMessage: FullMessage, database: AppDatabase, auth: AuthHandle,
    beforeAdmission: (@MainActor () async throws -> Void)? = nil,
    resume: (@MainActor (TransactionSendMessage) -> Bool)? = nil,
    admit: @MainActor (TransactionSendMessage) -> Bool
  ) async throws {
    let message = fullMessage.message
    guard message.status == .failed, message.out == true else { return }
    let account = try auth.beginAccountMutation()
    guard message.fromId == account.userID else { return }
    let key = "\(account.userID):\(message.chatId):\(message.messageId)"
    guard activeMessages.insert(key).inserted else { return }
    defer { activeMessages.remove(key) }
    let stillFailed = try await database.dbWriter.read { db in
      try auth.validateAccountMutation(account)
      let stored = try Message.fetchOne(db, key: ["messageId": message.messageId, "chatId": message.chatId])
      return stored?.status == .failed && stored?.fromId == account.userID
    }
    guard stillFailed else { return }
    try await beforeAdmission?()
    try auth.validateAccountMutation(account)

    // An album failed as a whole, so it is resent as a whole: every failed item, in one call.
    if let resume, let groupedId = message.groupedId, message.messageId < 0 {
      let items = try await database.dbWriter.read { db in
        try auth.validateAccountMutation(account)
        return try FullMessageQuery()
          .filter(Column("chatId") == message.chatId && Column("groupedId") == groupedId)
          .filter(Column("fromId") == account.userID && Column("messageId") < 0)
          .filter(Column("status") == MessageSendingStatus.failed.rawValue)
          // Items of one album can share a date; insertion order keeps the photos in place.
          .order(Column("date").asc, Column("globalId").asc)
          .fetchAll(db)
      }
      let sends = items.compactMap { item in
        TransactionSendMessage(recovering: item.message, mediaItems: mediaItems(for: item)).map { (item.message, $0) }
      }
      if sends.count > 1 {
        AlbumSendCoordinator.shared.register(
          groupedId: groupedId,
          transactionIds: sends.map(\.1.id),
          replyToMsgId: sends.first?.1.replyToMsgId,
          uploads: sends.map { _, send in { _ = try? await send.uploadAttachment() } }
        )
        for (item, send) in sends {
          guard try await setStatus(of: item, from: .failed, to: .sending, database: database, auth: auth, account: account)
          else {
            AlbumSendCoordinator.shared.ended(transactionId: send.id, .removed)
            continue
          }
          if !resume(send) {
            AlbumSendCoordinator.shared.ended(transactionId: send.id, .removed)
            _ = try? await setStatus(of: item, from: .sending, to: .failed, database: database, auth: auth, account: account)
          }
        }
        return
      }
    }

    // Resend under the original identity when the row has one. If the last attempt's send
    // actually reached the server (a timeout or lost response), the server's random-id dedupe
    // returns that message instead of creating a second copy.
    if let resume,
       let recovered = TransactionSendMessage(recovering: message, mediaItems: mediaItems(for: fullMessage))
    {
      guard try await setStatus(
        of: message, from: .failed, to: .sending, resendingAs: recovered.id,
        database: database, auth: auth, account: account
      ) else { return }
      if !resume(recovered) {
        // Rejected admission (logout or reset): leave the row failed so Retry stays available.
        _ = try? await setStatus(of: message, from: .sending, to: .failed, database: database, auth: auth, account: account)
      }
      return
    }

    // Admit before deleting. An account transition or rejected admission leaves
    // the recoverable failed row and its original media untouched.
    guard admit(.init(
      text: message.text, peerId: message.peerId, chatId: message.chatId,
      mediaItems: mediaItems(for: fullMessage), replyToMsgId: message.repliedToMessageId,
      isSticker: message.isSticker, sticker: message.sticker, gifId: message.unsentGifID,
      remoteVideo: message.remoteVideo, entities: message.entities
    )) else { return }
    let deleted = try await database.dbWriter.write { db in
      try auth.validateAccountMutation(account)
      guard let stored = try Message.fetchOne(db, key: [
        "messageId": message.messageId, "chatId": message.chatId,
      ]), stored.status == .failed, stored.fromId == account.userID else { return false }
      try Message.deleteMessages(db, messageIds: [message.messageId], chatId: message.chatId)
      return true
    }
    try auth.validateAccountMutation(account)
    if deleted { MessagesPublisher.shared.messagesDeleted(messageIds: [message.messageId], peer: message.peerId) }
  }

  /// `resendingAs` also records the new attempt's transaction id and dates the message now, so a
  /// retried message is the chat's newest here as it will be for everyone else.
  private static func setStatus(
    of message: Message, from: MessageSendingStatus, to: MessageSendingStatus, resendingAs transactionId: String? = nil,
    database: AppDatabase, auth: AuthHandle, account: AuthAccountMutationToken
  ) async throws -> Bool {
    let updated = try await database.dbWriter.write { db -> Message? in
      try auth.validateAccountMutation(account)
      let changed = try Message
        .filter(Column("messageId") == message.messageId && Column("chatId") == message.chatId)
        .filter(Column("status") == from.rawValue)
        .filter(Column("fromId") == account.userID)
        .updateAll(db, Column("status").set(to: to.rawValue))
      guard changed > 0 else { return nil }
      if let transactionId {
        let date = try Chat.optimisticSendDate(db, chatId: message.chatId, proposed: Date())
        try Message
          .filter(Column("messageId") == message.messageId && Column("chatId") == message.chatId)
          .updateAll(db, Column("transactionId").set(to: transactionId), Column("date").set(to: date))
        try Chat.updateLastMsgId(db, chatId: message.chatId, lastMsgId: message.messageId, date: date)
      }
      return try Message.fetchOne(db, key: ["messageId": message.messageId, "chatId": message.chatId])
    }
    guard let updated else { return false }
    MessagesPublisher.shared.messageUpdatedSync(message: updated, peer: updated.peerId, animated: false)
    return true
  }
}

@MainActor
public enum PendingMessageCanceller {
  @discardableResult
  public static func cancel(_ fullMessage: FullMessage) -> Bool {
    // A view can still show it in a thread that another has replaced since.
    let temporaryId = fullMessage.message.messageId
    let stored = try? AppDatabase.shared.reader.read { db in try Message.pending(db, temporaryId: temporaryId) }
    let message = stored ?? fullMessage.message
    guard message.status == .sending, message.messageId < 0,
          let account = try? Auth.shared.handle.beginAccountMutation(),
          account.userID == message.fromId else { return false }
    let transactionID = message.transactionId.flatMap { $0.isEmpty ? nil : $0 }
    guard transactionID != nil || message.randomId != nil else { return false }
    // The send may already be on its way; if it lands anyway, it's deleted there.
    if let randomID = message.randomId {
      CancelledSends.shared.record(randomId: randomID, chatId: message.chatId, peerId: message.peerId)
    }
    if let transactionID { Transactions.shared.cancel(transactionId: transactionID) }
    let media = FailedMessageResender.mediaItems(for: fullMessage)
    Task {
      do {
        try Auth.shared.handle.validateAccountMutation(account)
        for item in media { try await FileUploader.shared.cancel(media: item, accountToken: account) }
        if transactionID == nil, let randomID = message.randomId {
          await Api.realtime.cancelTransaction(where: {
            guard $0.transaction.method == .sendMessage,
                  case let .sendMessage(input) = $0.transaction.input else { return false }
            return input.randomID == randomID
          })
        }
        let deleted = try await AppDatabase.shared.dbWriter.write { db -> Message? in
          try Auth.shared.handle.validateAccountMutation(account)
          guard let stored = try Message.pending(db, temporaryId: message.messageId),
                stored.status == .sending, stored.fromId == account.userID else { return nil }
          return try Message.deletePending(db, temporaryId: message.messageId)
        }
        try Auth.shared.handle.validateAccountMutation(account)
        if let deleted {
          MessagesPublisher.shared.messagesDeleted(messageIds: [deleted.messageId], peer: deleted.peerId)
        }
      } catch { Log.shared.error("Failed to cancel pending media message", error: error) }
    }
    return true
  }
}

enum SendMessageUploadCoordinator {
  static func beginOrJoinUpload<T>(
    _ startUpload: () async throws -> T
  ) async throws -> T? {
    try Task.checkCancellation()
    do {
      return try await startUpload()
    } catch FileUploadError.uploadAlreadyInProgress {
      return nil
    }
  }

  static func waitForUpload(_ task: Task<UploadResult, any Error>) async throws -> UploadResult {
    try Task.checkCancellation()
    let (results, continuation) = AsyncStream<Result<UploadResult, any Error>>.makeStream(
      bufferingPolicy: .bufferingNewest(1)
    )
    let waiter = Task {
      continuation.yield(await task.result)
      continuation.finish()
    }
    defer {
      waiter.cancel()
      continuation.finish()
    }

    // Uploads can be shared by multiple sends. Cancel this wait without stopping
    // another message's transfer; AsyncStream wakes a cancelled iterator.
    var iterator = results.makeAsyncIterator()
    guard let result = await iterator.next() else { throw CancellationError() }
    try Task.checkCancellation()
    return try result.get()
  }
}

public struct TransactionSendMessage: Transaction {
  // Properties
  public var text: String? = nil
  public var peerId: Peer
  public var chatId: Int64
  public var attachments: [SendMessageAttachment]
  public var replyToMsgId: Int64? = nil
  public var isSticker: Bool? = nil
  /// The pack sticker to send again.
  public var sticker: InlineProtocol.Sticker? = nil
  /// The GIF to send again.
  public var gifId: Int64? = nil
  public var remoteVideo: InlineProtocol.RemoteVideo? = nil
  public var entities: MessageEntities? = nil
  public var sendMode: MessageSendMode? = nil
  /// Album id shared with the other photos and videos sent with this one (`TransactionSendMessage.sends`).
  public var groupedId: Int64? = nil

  // Config
  public var id = UUID().uuidString
  public var config = TransactionConfig(maxRetries: 30, retryDelay: 4, executionTimeout: 600)
  public var date = Date()

  // State
  public var randomId: Int64
  public var peerUserId: Int64? = nil
  public var peerThreadId: Int64? = nil
  public var temporaryMessageId: Int64

  enum CodingKeys: String, CodingKey {
    case text
    case peerId
    case chatId
    case attachments
    case replyToMsgId
    case isSticker
    case sticker
    case gifId
    case remoteVideo
    case entities
    case sendMode
    case groupedId
    case id
    case config
    case date
    case randomId
    case peerUserId
    case peerThreadId
    case temporaryMessageId
  }

  public init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    text = try container.decodeIfPresent(String.self, forKey: .text)
    peerId = try container.decode(Peer.self, forKey: .peerId)
    chatId = try container.decode(Int64.self, forKey: .chatId)
    attachments = try container.decodeIfPresent([SendMessageAttachment].self, forKey: .attachments) ?? []
    replyToMsgId = try container.decodeIfPresent(Int64.self, forKey: .replyToMsgId)
    isSticker = try container.decodeIfPresent(Bool.self, forKey: .isSticker)
    sticker = try container.decodeIfPresent(Data.self, forKey: .sticker).map { try .init(serializedBytes: $0) }
    gifId = try container.decodeIfPresent(Int64.self, forKey: .gifId)
    remoteVideo = try container.decodeIfPresent(Data.self, forKey: .remoteVideo).map { try .init(serializedBytes: $0) }
    entities = try container.decodeIfPresent(MessageEntities.self, forKey: .entities)
    if let rawValue = try container.decodeIfPresent(Int.self, forKey: .sendMode) {
      sendMode = MessageSendMode(rawValue: rawValue) ?? .modeUnspecified
    } else {
      sendMode = nil
    }
    groupedId = try container.decodeIfPresent(Int64.self, forKey: .groupedId)
    id = try container.decodeIfPresent(String.self, forKey: .id) ?? UUID().uuidString
    let decodedConfig = try container.decodeIfPresent(TransactionConfig.self, forKey: .config)
      ?? TransactionConfig(maxRetries: 30, retryDelay: 4, executionTimeout: 600)
    config = Self.sendConfiguration(decodedConfig, hasAttachments: !attachments.isEmpty)
    date = try container.decodeIfPresent(Date.self, forKey: .date) ?? Date()
    randomId = try container.decode(Int64.self, forKey: .randomId)
    peerUserId = try container.decodeIfPresent(Int64.self, forKey: .peerUserId)
    peerThreadId = try container.decodeIfPresent(Int64.self, forKey: .peerThreadId)
    temporaryMessageId = try container.decode(Int64.self, forKey: .temporaryMessageId)

    if peerUserId == nil, case let .user(id) = peerId {
      peerUserId = id
    }
    if peerThreadId == nil, case let .thread(id) = peerId {
      peerThreadId = id
    }
  }

  public func encode(to encoder: Encoder) throws {
    var container = encoder.container(keyedBy: CodingKeys.self)
    try container.encodeIfPresent(text, forKey: .text)
    try container.encode(peerId, forKey: .peerId)
    try container.encode(chatId, forKey: .chatId)
    try container.encode(attachments, forKey: .attachments)
    try container.encodeIfPresent(replyToMsgId, forKey: .replyToMsgId)
    try container.encodeIfPresent(isSticker, forKey: .isSticker)
    try container.encodeIfPresent(sticker?.serializedData(), forKey: .sticker)
    try container.encodeIfPresent(gifId, forKey: .gifId)
    try container.encodeIfPresent(remoteVideo?.serializedData(), forKey: .remoteVideo)
    try container.encodeIfPresent(entities, forKey: .entities)
    if let sendMode = sendMode {
      try container.encode(sendMode.rawValue, forKey: .sendMode)
    }
    try container.encodeIfPresent(groupedId, forKey: .groupedId)
    try container.encode(id, forKey: .id)
    try container.encode(config, forKey: .config)
    try container.encode(date, forKey: .date)
    try container.encode(randomId, forKey: .randomId)
    try container.encodeIfPresent(peerUserId, forKey: .peerUserId)
    try container.encodeIfPresent(peerThreadId, forKey: .peerThreadId)
    try container.encode(temporaryMessageId, forKey: .temporaryMessageId)
  }

  public init(
    text: String?,
    peerId: Peer,
    chatId: Int64,
    mediaItems: [FileMediaItem] = [],
    replyToMsgId: Int64? = nil,
    isSticker: Bool? = nil,
    sticker: InlineProtocol.Sticker? = nil,
    gifId: Int64? = nil,
    remoteVideo: InlineProtocol.RemoteVideo? = nil,
    entities: MessageEntities? = nil,
    sendMode: MessageSendMode? = nil,
    groupedId: Int64? = nil
  ) {
    self.text = text
    self.peerId = peerId
    self.chatId = chatId
    self.isSticker = isSticker
    self.sticker = sticker
    self.gifId = gifId
    self.remoteVideo = remoteVideo
    self.entities = entities
    self.sendMode = sendMode
    self.groupedId = groupedId
    attachments = mediaItems.map { SendMessageAttachment(media: $0) }
    config = Self.sendConfiguration(config, hasAttachments: !attachments.isEmpty)
    self.replyToMsgId = replyToMsgId
    randomId = Int64.random(in: 0 ... Int64.max)
    peerUserId = if case let .user(id) = peerId { id } else { nil }
    peerThreadId = if case let .thread(id) = peerId { id } else { nil }
    temporaryMessageId = -1 * randomId

    if !attachments.isEmpty {
      // iterate over attachments and attach random id to all
      for i in 0 ..< attachments.count {
        if i == 0 {
          attachments[0].randomId = randomId
        } else {
          Log.shared.warning("Multiple attachments in send message transaction not supported yet")
          // self.attachments[i].randomId = Int64.random(in: Int64.min ... Int64.max)
        }
      }
    }
  }

  /// Rebuilds the send for an outgoing row that failed or that a terminated process left in
  /// `.sending`. Reuses the row's identity (transaction id, random id, temporary id) so the
  /// server's per-sender random-id dedupe makes the resend idempotent and the
  /// existing optimistic row is reconciled instead of duplicated. A RealtimeV2 row has no
  /// transaction id, so it keeps the new one.
  init?(recovering message: Message, mediaItems: [FileMediaItem]) {
    guard message.messageId < 0, let randomId = message.randomId else { return nil }
    self.init(
      text: message.text,
      peerId: message.peerId,
      chatId: message.chatId,
      mediaItems: mediaItems,
      replyToMsgId: message.repliedToMessageId,
      isSticker: message.isSticker,
      sticker: message.sticker,
      gifId: message.unsentGifID,
      remoteVideo: message.remoteVideo,
      entities: message.entities,
      groupedId: message.groupedId
    )
    if let transactionId = message.transactionId, !transactionId.isEmpty { id = transactionId }
    date = message.date
    self.randomId = randomId
    temporaryMessageId = message.messageId
    if !attachments.isEmpty {
      attachments[0].randomId = randomId
    }
  }

  private static func sendConfiguration(_ config: TransactionConfig, hasAttachments: Bool) -> TransactionConfig {
    guard hasAttachments else { return config }
    // Upload parts have bounded RPC stall timeouts, and final send has its own
    // RPC timeout. An overall deadline would fail a healthy large transfer.
    // Apply this on decode too so persisted sends do not retain the old deadline.
    return TransactionConfig(maxRetries: config.maxRetries, retryDelay: config.retryDelay, executionTimeout: 0)
  }

  // Methods
  public func optimistic() {
    let media = attachments.first?.media
    let voiceContent = media?.asVoiceContent()
    Log.shared.debug("Optimistic send message \(media.debugDescription)")
    guard let currentUserId = Auth.getCurrentUserId() else {
      Log.shared.error("Skipping optimistic send message because current user id is missing")
      return
    }

    let message = Message(
      messageId: temporaryMessageId,
      randomId: randomId,
      fromId: currentUserId,
      date: date,
      text: text,
      peerUserId: peerUserId,
      peerThreadId: peerThreadId,
      chatId: chatId,
      out: true,
      status: .sending,
      repliedToMessageId: replyToMsgId,
      fileId: nil,
      photoId: media?.asPhotoId(),
      videoId: media?.asVideoId(),
      documentId: media?.asDocumentId(),
      contentPayload: voiceContent == nil && sticker == nil && gifId == nil && remoteVideo == nil ? nil : .with {
        if let voiceContent { $0.voice = voiceContent }
        if let sticker { $0.sticker = sticker }
        if let gifId { $0.gifID = gifId }
        if let remoteVideo { $0.remoteVideo = remoteVideo }
      },
      blockContentPayload: .literalBlocks(text: text, entities: entities),
      transactionId: id,
      isSticker: isSticker,
      entities: entities,
      groupedId: groupedId
    )

    // When I remove this task, or make it a sync call, I get frame drops in very fast sending
    // (mo a few months later) TRADE OFFS BABY
    // Task { @MainActor in

    Task(priority: .userInitiated) { // off main actor for db write
      let newMessage = try? AppDatabase.shared.dbWriter.write { db in
        do {
          // Never dated before the chat's newest message (a device clock behind the server's).
          var message = message
          message.date = try Chat.optimisticSendDate(db, chatId: message.chatId, proposed: message.date)

          // Save message
          try message.save(db)

          // Update last message id
          try Chat
            .updateLastMsgId(
              db,
              chatId: message.chatId,
              lastMsgId: message.messageId,
              date: message.date
            )

          // Fetch full message for update
          return try FullMessageQuery()
            .filter(Column("messageId") == message.messageId)
            .filter(Column("chatId") == message.chatId)
            .fetchOne(db)
        } catch {
          Log.shared.error("Failed to save and fetch message", error: error)
          return nil
        }
      }

      Task(priority: .userInitiated) { @MainActor in
        if let newMessage {
          MessagesPublisher.shared.messageAddedSync(fullMessage: newMessage, peer: peerId)
        } else {
          Log.shared.error("Failed to save message and push update")
        }
      }
    }
  }

  public func execute() async throws -> [InlineProtocol.Update] {
    try Task.checkCancellation()
    // Clear typing. An attachment's sending status replaces it and sends its own stop.
    if attachments.isEmpty {
      Task {
        await ComposeActions.shared.stoppedTyping(for: peerId)
      }
    }

    let date = Date()
    var inputMedia: InputMedia? = nil

    // Joins the upload an album started for this item, if any.
    inputMedia = try await uploadAttachment()

    // Never turn an attachment send into a text-only (or empty) message when the
    // upload finished without a server id; fail so the user can retry.
    if !attachments.isEmpty, inputMedia == nil {
      throw FileUploadError.failedToUpload
    }

    // An album goes out in one call once every item is uploaded.
    if let groupedId, let inputMedia, AlbumSendCoordinator.shared.isRegistered(transactionId: id) {
      let item = InputMultiMediaItem.with {
        $0.randomID = randomId
        $0.media = inputMedia
        if let text { $0.message = text }
        if let entities { $0.entities = entities }
      }
      switch try await AlbumSendCoordinator.shared.arrive(transactionId: id, item: item) {
        case .sent:
          // The item that sent the album applies its updates.
          return []
        case let .send(items, transactionIds, replyToMsgId):
          return try await sendAlbum(
            groupedId: groupedId, items: items, transactionIds: transactionIds,
            replyToMsgId: replyToMsgId, date: date
          )
        case .alone:
          break
      }
    }

    // Uploads overlap; the final sends in a chat go out in admission order.
    await OutgoingSendOrder.shared.waitForTurn(transactionId: id)
    let destination = try await destination()
    try Task.checkCancellation()

    // input for send message
    let input: SendMessageInput = .with {
      $0.peerID = destination.toInputPeer()
      $0.randomID = randomId
      $0.temporarySendDate = optimisticMessageTimestamp(for: date)
      $0.isSticker = isSticker ?? false

      if let text { $0.message = text }
      if let replyToMsgId { $0.replyToMsgID = replyToMsgId }
      if let inputMedia { $0.media = inputMedia }
      if let sticker { $0.media = .fromStickerId(sticker.id) }
      if let gifId { $0.media = .fromGifId(gifId) }
      if let remoteVideo { $0.media = .fromRemoteVideo(remoteVideo) }
      if let entities { $0.entities = entities }
      if let sendMode { $0.sendMode = sendMode }
      if let groupedId, inputMedia != nil { $0.groupedID = groupedId }
    }

    // Keep upload persistence/retries here while finalizing through the primary socket.
    let result_ = try await Api.realtime.callRpcDirect(
      method: .sendMessage,
      input: .sendMessage(input)
    )

    guard case let .sendMessage(result) = result_ else {
      throw SendMessageError.failed
    }

    return result.updates
  }

  /// A thread opened on a reserved id may still be on its way to the server, or be replaced by
  /// another. If its creation failed, the server refuses the send and the message can be retried.
  /// Asked last, right before sending: the message can move while it waits its turn.
  private func destination() async throws -> Peer {
    try await Chat.sendDestination(of: temporaryMessageId, from: peerId, in: .shared)
  }

  /// Sends a whole album (`AlbumSendCoordinator`), after every send ahead of it in the chat.
  private func sendAlbum(
    groupedId: Int64,
    items: [InputMultiMediaItem],
    transactionIds: [String],
    replyToMsgId: Int64?,
    date: Date
  ) async throws -> [InlineProtocol.Update] {
    do {
      await OutgoingSendOrder.shared.waitForTurn(anyOf: Set(transactionIds))
      let destination = try await destination()
      try Task.checkCancellation()
      let input = SendMultiMediaInput.with {
        $0.peerID = destination.toInputPeer()
        $0.groupedID = groupedId
        $0.items = items
        $0.temporarySendDate = optimisticMessageTimestamp(for: date)
        if let replyToMsgId { $0.replyToMsgID = replyToMsgId }
        if let sendMode { $0.sendMode = sendMode }
      }
      let result = try await Api.realtime.callRpcDirect(method: .sendMultiMedia, input: .sendMultiMedia(input))
      guard case let .sendMultiMedia(result) = result else { throw SendMessageError.failed }
      AlbumSendCoordinator.shared.sendSucceeded(transactionId: id)
      return result.updates
    } catch {
      AlbumSendCoordinator.shared.sendFailed(transactionId: id)
      throw error
    }
  }

  /// Uploads the attachment, or joins its upload, and returns its server media.
  func uploadAttachment() async throws -> InputMedia? {
    var inputMedia: InputMedia? = nil
    if let attachment = attachments.first {
      switch attachment.media {
        case let .photo(photoInfo):
          guard let localPhotoId = photoInfo.photo.id else {
            throw FileUploadError.invalidPhotoId
          }

          // The status ends on every exit: success, failure, retry or cancel.
          inputMedia = try await ComposeActions.withActivity(.uploadingPhoto, in: peerId) {
            _ = try await SendMessageUploadCoordinator.beginOrJoinUpload {
              try await FileUploader.shared.uploadPhoto(photoInfo: photoInfo)
            }
            return try await FileUploader.shared.waitForUpload(photoLocalId: localPhotoId)?.photoId
              .map(InputMedia.fromPhotoId)
          }

        case let .video(videoInfo):
          let localVideoId = try await FileUploader.shared.resolveLocalVideoId(for: videoInfo.video)

          inputMedia = try await ComposeActions.withActivity(.uploadingVideo, in: peerId) {
            _ = try await SendMessageUploadCoordinator.beginOrJoinUpload {
              try await FileUploader.shared.uploadVideo(videoInfo: videoInfo)
            }
            return try await FileUploader.shared.waitForUpload(videoLocalId: localVideoId)?.videoId
              .map(InputMedia.fromVideoId)
          }

        case let .document(documentInfo):
          let localDocumentIdForNotifications = documentInfo.document.id
          guard let localDocumentId = documentInfo.document.id else {
            throw FileUploadError.invalidDocumentId
          }

          if let localDocumentIdForNotifications {
            Log.shared.debug("📤 Sending DocumentUploadStarted notification for document ID: \(localDocumentIdForNotifications)")
            Task { @MainActor in
              NotificationCenter.default.post(
                name: NSNotification.Name("DocumentUploadStarted"),
                object: nil,
                userInfo: ["documentId": localDocumentIdForNotifications]
              )
            }
          }

          do {
            inputMedia = try await ComposeActions.withActivity(.uploadingDocument, in: peerId) {
              _ = try await SendMessageUploadCoordinator.beginOrJoinUpload {
                try await FileUploader.shared.uploadDocument(documentInfo: documentInfo)
              }
              return try await FileUploader.shared.waitForUpload(documentLocalId: localDocumentId)?.documentId
                .map(InputMedia.fromDocumentId)
            }

            Task { @MainActor in
              NotificationCenter.default.post(
                name: NSNotification.Name("DocumentUploadCompleted"),
                object: nil,
                userInfo: ["documentId": localDocumentId]
              )
            }
          } catch {
            // Notify UI that document upload failed
            if let localDocumentIdForNotifications {
              Task { @MainActor in
                NotificationCenter.default.post(
                  name: NSNotification.Name("DocumentUploadFailed"),
                  object: nil,
                  userInfo: ["documentId": localDocumentIdForNotifications, "error": error]
                )
              }
            } else {
              Log.shared.warning("Unable to post DocumentUploadFailed notification without a local document ID")
            }
            throw error
          }

        case let .voice(voiceContent):
          let localVoiceId = voiceContent.voiceID
          guard localVoiceId != 0 else {
            throw FileUploadError.invalidVoiceId
          }

          _ = try await SendMessageUploadCoordinator.beginOrJoinUpload {
            try await FileUploader.shared.uploadVoice(voiceContent: voiceContent)
          }

          if let voiceServerId = try await FileUploader.shared.waitForUpload(voiceLocalId: localVoiceId)?.voiceId {
            inputMedia = .fromVoiceId(voiceServerId)
          }
      }
    }

    return inputMedia
  }

  public func shouldRetryOnFail(error: Error) -> Bool {
    // Another item of the album failed for good; the album fails with it.
    if error is AlbumSendCoordinator.AlbumError { return false }

    if let error = error as? FileUploadError {
      switch error {
      case .failedToUpload, .invalidPhoto, .invalidVideo, .invalidDocument, .invalidVoice,
           .invalidPhotoId, .invalidDocumentId, .invalidVideoId, .invalidVoiceId, .invalidVideoMetadata:
        // Deterministic: retrying returns the same cached result and blocks the chat's later sends.
        return false
      default:
        break
      }
    }

    if let error = error as? NativeMediaUploadError {
      switch error {
      case .emptySource, .fileTooLarge, .invalidGeometry, .sourceChanged, .canceled, .expired, .processingTimedOut:
        return false
      case let .rejected(_, retryable):
        return retryable
      case .unauthenticated, .unexpectedResponse:
        return true
      }
    }

    if let error = error as? APIError {
      switch error {
        case let .error(_, errorCode, _):
          if let errorCode, (400 ... 499).contains(errorCode), errorCode != 429 {
            return false
          }
          return true
        case let .httpError(statusCode):
          if (400 ... 499).contains(statusCode), statusCode != 429 {
            return false
          }
          return true
        case .invalidURL:
          return false
        case .invalidResponse, .decodingError, .networkError, .rateLimited:
          return true
      }
    }

    if let error = error as? RealtimeAPIError {
      switch error {
        case let .rpcError(_, _, code):
          switch code {
            case 400, 401:
              return false

            default:
              return true
          }
        default:
          return true
      }
    }

    if let error = error as? RealtimeDirectRpcError {
      switch error {
      case let .rpcError(_, _, code):
        return code != 400 && code != 401
      case .notAuthorized:
        return false
      case .notConnected, .timeout, .commitOutcomeUnknown, .capacityExceeded, .unknown:
        return true
      }
    }

    // Deterministic local failures: a missing or unreadable file, or a cancellation, fails the
    // same way every time and would hold the chat's later sends behind 30 retries.
    if error is CancellationError || error is CocoaError { return false }
    if let urlError = error as? URLError { return urlError.code != .cancelled }

    return true
  }

  public func retryLimit(for error: Error) -> Int {
    if case .unexpectedResponse = error as? NativeMediaUploadError { return 2 }
    return config.maxRetries
  }

  /// Offline is not a failure: the send waits for the connection and keeps its attempts.
  public func waitsForConnection(after error: Error) -> Bool {
    Self.isConnectivityError(error)
  }

  static func isConnectivityError(_ error: Error) -> Bool {
    if case .notConnected? = error as? RealtimeDirectRpcError { return true }
    if let urlError = error as? URLError {
      switch urlError.code {
        case .notConnectedToInternet, .networkConnectionLost, .dataNotAllowed, .internationalRoamingOff:
          return true
        default:
          return false
      }
    }
    return false
  }

  /// 2, 4, 8 … 60 seconds with ±20% jitter. A fixed 4 s ran a send's 30 attempts out in about
  /// two minutes; this spreads them over roughly 25, long enough to ride out a server incident.
  public func retryDelay(afterAttempt attempt: Int, error: Error) -> TimeInterval {
    Self.backoff(afterAttempt: attempt) * Double.random(in: 0.8 ... 1.2)
  }

  static func backoff(afterAttempt attempt: Int) -> TimeInterval {
    min(60, 2 * pow(2, Double(max(0, attempt - 1))))
  }

  public func didSucceed(result: [InlineProtocol.Update]) async {
    // The server already ordered this send; release the next one before the local apply.
    AlbumSendCoordinator.shared.ended(transactionId: id, .succeeded)
    OutgoingSendOrder.shared.finish(transactionId: id)
    await Api.realtime.applyUpdates(result)

    #if os(iOS)
    Task(priority: .userInitiated) { @MainActor in
      SendMessageFeedback.shared.playHapticFeedback()
    }
    #endif
  }

  public func didFail(error: Error?) async {
    AlbumSendCoordinator.shared.ended(transactionId: id, .failed)
    OutgoingSendOrder.shared.finish(transactionId: id)
    Log.shared.error("Failed to send message", error: error)

    // An album fails as a whole; only the item that failed reports it.
    if !attachments.isEmpty, !(error is AlbumSendCoordinator.AlbumError) {
      // Observers show a toast (SwiftUI `onReceive` delivers on the posting thread).
      let temporaryMessageId = temporaryMessageId
      let stored = try? await AppDatabase.shared.reader.read { db in
        try Message.pending(db, temporaryId: temporaryMessageId)
      }
      let chatId = stored?.chatId ?? chatId
      let description = mediaSendFailureDescription(error: error)
      await MainActor.run {
        NotificationCenter.default.post(name: .mediaSendFailed, object: nil, userInfo: [
          "chatId": chatId,
          "temporaryMessageId": temporaryMessageId,
          "message": description,
        ])
      }
    }

    guard let currentUserId = Auth.getCurrentUserId() else {
      return
    }
    // Mark as failed
    do {
      let message = try await AppDatabase.shared.dbWriter.write { db in
        try Message
          .filter(Column("randomId") == randomId && Column("fromId") == currentUserId)
          .updateAll(
            db,
            Column("status").set(to: MessageSendingStatus.failed.rawValue)
          )
        return try Message.pending(db, temporaryId: temporaryMessageId)
      }

      // Update UI
      if let message {
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.1) {
          MessagesPublisher.shared
            .messageUpdatedSync(message: message, peer: message.peerId, animated: true)
        }
      }
    } catch {
      Log.shared.error("Failed to update message status on failure", error: error)
    }
  }

  public func rollback() async {
    AlbumSendCoordinator.shared.ended(transactionId: id, .removed)
    OutgoingSendOrder.shared.finish(transactionId: id)
    do {
      // Remove from database and update chat state
      let deleted = try await AppDatabase.shared.dbWriter.write { db in
        try Message.deletePending(db, temporaryId: temporaryMessageId)
      }

      // Remove from cache
      await MessagesPublisher.shared
        .messagesDeleted(messageIds: [temporaryMessageId], peer: deleted?.peerId ?? peerId)
    } catch {
      Log.shared.error("Failed to rollback send message", error: error)
    }
  }

  enum SendMessageError: Error {
    case failed
  }

  private func mediaSendFailureDescription(error: Error?) -> String {
    // One whole sentence per kind, so translations don't splice an English noun.
    let sentence = switch attachments.first?.media {
      case .photo: String(localized: "Couldn't send the photo.")
      case .video: String(localized: "Couldn't send the video.")
      case .document: String(localized: "Couldn't send the file.")
      case .voice: String(localized: "Couldn't send the voice message.")
      case nil: String(localized: "Couldn't send the attachment.")
    }

    let detail = error?.localizedDescription.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    return detail.isEmpty ? sentence : "\(sentence) \(detail)"
  }
}
