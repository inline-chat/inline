import Auth
import Foundation
import GRDB
import InlineProtocol
import Logger
import RealtimeV2

#if os(iOS)
import UIKit
#endif

public struct SendMessageTransaction: Transaction2 {
  // Private
  private var log = Log.scoped("Transactions/SendMessage")

  // Properties
  public var method: InlineProtocol.Method = .sendMessage
  public var context: Context
  public var type: TransactionKindType = .mutation()
  public var reconnectReplayPolicy: TransactionReconnectPolicy? { .replaySafe }

  public struct Context: Sendable, Codable {
    public var text: String?
    public var peerId: Peer
    public var chatId: Int64
    public var replyToMsgId: Int64?
    public var isSticker: Bool?
    /// The pack sticker to send.
    public var sticker: InlineProtocol.Sticker?
    /// The GIF to send.
    public var gif: InlineProtocol.Gif?
    public var remoteVideo: InlineProtocol.RemoteVideo?
    public var isNudge: Bool
    public var entities: MessageEntities?
    public var sendMode: MessageSendMode?
    public var randomId: Int64
    public var temporaryMessageId: Int64

    enum CodingKeys: String, CodingKey {
      case text
      case peerId
      case chatId
      case replyToMsgId
      case isSticker
      case sticker
      case gif
      case remoteVideo
      case isNudge
      case entities
      case sendMode
      case randomId
      case temporaryMessageId
    }

    public init(
      text: String?,
      peerId: Peer,
      chatId: Int64,
      replyToMsgId: Int64?,
      isSticker: Bool?,
      sticker: InlineProtocol.Sticker? = nil,
      gif: InlineProtocol.Gif? = nil,
      remoteVideo: InlineProtocol.RemoteVideo? = nil,
      isNudge: Bool,
      entities: MessageEntities?,
      sendMode: MessageSendMode?,
      randomId: Int64,
      temporaryMessageId: Int64
    ) {
      self.text = text
      self.peerId = peerId
      self.chatId = chatId
      self.replyToMsgId = replyToMsgId
      self.isSticker = isSticker
      self.sticker = sticker
      self.gif = gif
      self.remoteVideo = remoteVideo
      self.isNudge = isNudge
      self.entities = entities
      self.sendMode = sendMode
      self.randomId = randomId
      self.temporaryMessageId = temporaryMessageId
    }

    public init(from decoder: Decoder) throws {
      let container = try decoder.container(keyedBy: CodingKeys.self)
      text = try container.decodeIfPresent(String.self, forKey: .text)
      peerId = try container.decode(Peer.self, forKey: .peerId)
      chatId = try container.decode(Int64.self, forKey: .chatId)
      replyToMsgId = try container.decodeIfPresent(Int64.self, forKey: .replyToMsgId)
      isSticker = try container.decodeIfPresent(Bool.self, forKey: .isSticker)
      sticker = try container.decodeIfPresent(Data.self, forKey: .sticker).map { try .init(serializedBytes: $0) }
      gif = try container.decodeIfPresent(Data.self, forKey: .gif).map { try .init(serializedBytes: $0) }
      remoteVideo = try container.decodeIfPresent(Data.self, forKey: .remoteVideo).map { try .init(serializedBytes: $0) }
      isNudge = try container.decodeIfPresent(Bool.self, forKey: .isNudge) ?? false
      entities = try container.decodeIfPresent(MessageEntities.self, forKey: .entities)
      if let rawValue = try container.decodeIfPresent(Int.self, forKey: .sendMode) {
        sendMode = MessageSendMode(rawValue: rawValue) ?? .modeUnspecified
      } else {
        sendMode = nil
      }
      randomId = try container.decode(Int64.self, forKey: .randomId)
      temporaryMessageId = try container.decode(Int64.self, forKey: .temporaryMessageId)
    }

    public func encode(to encoder: Encoder) throws {
      var container = encoder.container(keyedBy: CodingKeys.self)
      try container.encodeIfPresent(text, forKey: .text)
      try container.encode(peerId, forKey: .peerId)
      try container.encode(chatId, forKey: .chatId)
      try container.encodeIfPresent(replyToMsgId, forKey: .replyToMsgId)
      try container.encodeIfPresent(isSticker, forKey: .isSticker)
      try container.encodeIfPresent(sticker?.serializedData(), forKey: .sticker)
      try container.encodeIfPresent(gif?.serializedData(), forKey: .gif)
      try container.encodeIfPresent(remoteVideo?.serializedData(), forKey: .remoteVideo)
      if isNudge {
        try container.encode(isNudge, forKey: .isNudge)
      }
      try container.encodeIfPresent(entities, forKey: .entities)
      if let sendMode = sendMode {
        try container.encode(sendMode.rawValue, forKey: .sendMode)
      }
      try container.encode(randomId, forKey: .randomId)
      try container.encode(temporaryMessageId, forKey: .temporaryMessageId)
    }

    /// What the unsent message keeps, to show itself and to be sent again by.
    var contentPayload: Client_MessageContentPayload? {
      guard sticker != nil || gif != nil || remoteVideo != nil else { return nil }
      return .with {
        if let sticker { $0.sticker = sticker }
        if let gif { $0.gifID = gif.id }
        if let remoteVideo { $0.remoteVideo = remoteVideo }
      }
    }
  }

  public init(
    text: String?,
    peerId: Peer,
    chatId: Int64,
    replyToMsgId: Int64? = nil,
    isSticker: Bool? = nil,
    sticker: InlineProtocol.Sticker? = nil,
    gif: InlineProtocol.Gif? = nil,
    remoteVideo: InlineProtocol.RemoteVideo? = nil,
    isNudge: Bool = false,
    entities: MessageEntities? = nil,
    sendMode: MessageSendMode? = nil
  ) {
    let randomId = Int64.random(in: 1 ... Int64.max)
    context = Context(
      text: text,
      peerId: peerId,
      chatId: chatId,
      replyToMsgId: replyToMsgId,
      isSticker: isSticker ?? (sticker == nil ? nil : true),
      sticker: sticker,
      gif: gif,
      remoteVideo: remoteVideo,
      isNudge: isNudge,
      entities: entities,
      sendMode: sendMode,
      randomId: randomId,
      temporaryMessageId: -1 * randomId
    )
  }

  public func input(from context: Context) -> InlineProtocol.RpcCall.OneOf_Input? {
    .sendMessage(.with {
      $0.peerID = context.peerId.toInputPeer()
      $0.randomID = context.randomId
      $0.temporarySendDate = optimisticMessageTimestamp()
      $0.isSticker = context.isSticker ?? false

      if let text = context.text { $0.message = text }
      if let replyToMsgId = context.replyToMsgId { $0.replyToMsgID = replyToMsgId }
      if let entities = context.entities { $0.entities = entities }
      if let sendMode = context.sendMode { $0.sendMode = sendMode }
      if context.isNudge { $0.media = InputMedia.fromNudge() }
      if let sticker = context.sticker { $0.media = InputMedia.fromStickerId(sticker.id) }
      if let gif = context.gif { $0.media = InputMedia.fromGifId(gif.id) }
      if let remoteVideo = context.remoteVideo { $0.media = InputMedia.fromRemoteVideo(remoteVideo) }
    })
  }

  enum CodingKeys: String, CodingKey {
    case context
  }

  var peerUserId: Int64? {
    if case let .user(id) = context.peerId { id } else { nil }
  }

  var peerThreadId: Int64? {
    if case let .thread(id) = context.peerId { id } else { nil }
  }

  var peerId: Peer {
    context.peerId
  }

  public var blockers: [TransactionBlocker] {
    [.chatCreated(chatId: context.chatId)]
  }

  /// When another thread replaced this one, the message was moved there; send it there.
  public func redirectedAfterFailedDependency() async throws -> (any Transaction2)? {
    let moved = try await AppDatabase.shared.reader.read { db in
      try Message.unsentPeer(db, messageId: context.temporaryMessageId, movedFrom: context.chatId)
    }
    guard let moved, case let .thread(chatId) = moved else { return nil }
    var transaction = self
    transaction.context.peerId = moved
    transaction.context.chatId = chatId
    return transaction
  }

  public var executionKey: TransactionExecutionKey? {
    .chatMutation(chatID: context.chatId)
  }

  // Methods
  public func optimistic() async {
    log.debug("Optimistic send message")

    guard let fromId = Auth.shared.getCurrentUserId() else {
      log.error("Optimistic send message called without a current user id")
      return
    }

    let message = Message(
      messageId: context.temporaryMessageId,
      randomId: context.randomId,
      fromId: fromId,
      date: Date(), // Date here?
      text: context.text,
      peerUserId: peerUserId,
      peerThreadId: peerThreadId,
      chatId: context.chatId,
      out: true,
      status: .sending,
      repliedToMessageId: context.replyToMsgId,
      fileId: nil,
      photoId: nil,
      videoId: context.gif?.video.id,
      documentId: nil,
      contentPayload: context.contentPayload,
      blockContentPayload: .literalBlocks(text: context.text, entities: context.entities),
      transactionId: nil, // No longer using transaction ID in new system
      isSticker: context.isSticker,
      entities: context.entities
    )

    let newMessage = try? await AppDatabase.shared.dbWriter.write { db in
      do {
        // Never dated before the chat's newest message (a device clock behind the server's).
        var message = message
        message.date = try Chat.optimisticSendDate(db, chatId: message.chatId, proposed: message.date)

        if let gif = context.gif { try gif.saveVideo(db) }

        // Save message
        try message.save(db)

        // Update last message id
        try Chat.updateLastMsgId(
          db,
          chatId: message.chatId,
          lastMsgId: message.messageId,
          date: message.date
        )

        // Fetch full message for update
        let fullMessage = try FullMessageQuery()
          .filter(Column("messageId") == message.messageId)
          .filter(Column("chatId") == message.chatId)
          .fetchOne(db)
        #if os(macOS)
        // The message goes to the main queue as the write commits, ahead of database observers of the same write
        // (they read it first): published after the write's await returned, it waited 15 to 20 ms behind the
        // sidebar's refresh, and the sent message's row came 1 to 2 frames later.
        if let fullMessage {
          let peer = context.peerId
          db.afterNextTransaction { _ in
            DispatchQueue.main.async {
              MainActor.assumeIsolated {
                MessagesPublisher.shared.messageAddedSync(fullMessage: fullMessage, peer: peer)
              }
            }
          }
        }
        #endif
        return fullMessage
      } catch {
        log.error("Failed to save and fetch message", error: error)
        return nil
      }
    }

    #if os(iOS)
    Task(priority: .userInitiated) { @MainActor in
      if let newMessage {
        await MessagesPublisher.shared.messageAddedSync(fullMessage: newMessage, peer: context.peerId)
      } else {
        log.error("Failed to save message and push update")
      }
    }
    #else
    if newMessage == nil {
      log.error("Failed to save message and push update")
    }
    // The publish is queued on the main queue at commit; this hop runs after it, so remote execution can never
    // overtake the local projection.
    await MainActor.run {}
    #endif

    if let sticker = context.sticker {
      Task { @MainActor in StickerLibraryStore.shared.noteSent(sticker) }
    }
    if let gif = context.gif {
      Task { @MainActor in GifStore.shared.noteSent(gif) }
    }

    // Clear typing status (after the message: queued before it, its main actor work went ahead of the message)
    Task(priority: .utility) {
      await ComposeActions.shared.stoppedTyping(for: peerId)
    }
  }

  public func validateOptimisticState() async -> Bool {
    do {
      return try await AppDatabase.shared.reader.read { db in
        try Message.pending(db, temporaryId: context.temporaryMessageId) != nil
      }
    } catch {
      log.error("Failed to validate optimistic message", error: error)
      return false
    }
  }

  public func apply(_ result: RpcResult.OneOf_Result?) async throws(TransactionExecutionError) {
    guard case let .sendMessage(response) = result else {
      throw TransactionExecutionError.invalid
    }

    await Api.realtime.applyUpdates(response.updates)
  }

  public func failed(error: TransactionError2) async {
    log.error("Failed to send message", error: error)

    // The server refused the send because this bot isn't shared with the
    // sender. Learn that now, so the composer gives way to the reason instead
    // of leaving a failed bubble with no explanation.
    if case let .rpcError(rpcError) = error, rpcError.errorCode == .agentGrantRequired,
       case let .user(botUserId) = context.peerId
    {
      Task { @MainActor in await AgentGrantStore.shared.resolveAccess(botUserIDs: [botUserId]) }
    }

    guard let currentUserId = Auth.getCurrentUserId() else {
      return
    }

    // Mark as failed
    do {
      let message = try await AppDatabase.shared.dbWriter.write { db in
        try Message
          .filter(Column("randomId") == context.randomId && Column("fromId") == currentUserId)
          .updateAll(
            db,
            Column("status").set(to: MessageSendingStatus.failed.rawValue)
          )
        return try Message.pending(db, temporaryId: context.temporaryMessageId)
      }

      // Update UI
      if let message {
        Task { @MainActor in
          try await Task.sleep(for: .milliseconds(100))
          MessagesPublisher.shared.messageUpdatedSync(message: message, peer: message.peerId, animated: true)
        }
      }

      #if os(macOS)
      await MacNotifications.shared.showMessageFailedNotification(
        chatId: context.chatId,
        peerId: context.peerId
      )
      #endif
    } catch {
      log.error("Failed to update message status on failure", error: error)
    }
  }

  /// Offers Retry instead of leaving the message sending forever. Retry keeps the random id, so a
  /// send that did reach the server isn't posted twice.
  public func commitOutcomeUnknown() async {
    await failed(error: .commitOutcomeUnknownAfterReconnect)
  }

  public func cancelled() async {
    log.debug("Cancelled send message")

    do {
      // Remove from database and update chat state
      let deleted = try await AppDatabase.shared.dbWriter.write { db in
        try Message.deletePending(db, temporaryId: context.temporaryMessageId)
      }

      // Remove from UI cache
      Task { @MainActor in
        MessagesPublisher.shared.messagesDeleted(
          messageIds: [context.temporaryMessageId], peer: deleted?.peerId ?? context.peerId
        )
      }
    } catch {
      log.error("Failed to cancel send message", error: error)
    }
  }
}

// Helper

public extension Transaction2 where Self == SendMessageTransaction {
  static func sendMessage(
    text: String?,
    peerId: Peer,
    chatId: Int64,
    replyToMsgId: Int64? = nil,
    isSticker: Bool? = nil,
    sticker: InlineProtocol.Sticker? = nil,
    gif: InlineProtocol.Gif? = nil,
    remoteVideo: InlineProtocol.RemoteVideo? = nil,
    isNudge: Bool = false,
    entities: MessageEntities? = nil,
    sendMode: MessageSendMode? = nil
  ) -> SendMessageTransaction {
    SendMessageTransaction(
      text: text,
      peerId: peerId,
      chatId: chatId,
      replyToMsgId: replyToMsgId,
      isSticker: isSticker,
      sticker: sticker,
      gif: gif,
      remoteVideo: remoteVideo,
      isNudge: isNudge,
      entities: entities,
      sendMode: sendMode
    )
  }
}
