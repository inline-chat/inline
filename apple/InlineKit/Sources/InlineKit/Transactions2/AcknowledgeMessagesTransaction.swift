import Auth
import Foundation
import GRDB
import InlineProtocol
import Logger
import RealtimeV2

/// Durable state remains server-owned. Existing transaction-journal metadata
/// identifies one ephemeral resident-row projection; it is never written to
/// the acknowledgement table.
public struct AcknowledgeMessagesTransaction: Transaction2 {
  public var method: InlineProtocol.Method = .acknowledgeMessages
  public var type: TransactionKindType = .mutation()
  public var context: Context

  public struct Context: Codable, Sendable {
    public var peerId: Peer
    public var chatId: Int64
    public var maxId: Int64
    public var perMessage: Bool
    public var clear: Bool
    public var expectedRevision: Int64
    public var userId: Int64
    public var previousAcknowledgement: Acknowledgement?
    public var optimisticRequestId: UUID

    enum CodingKeys: String, CodingKey {
      case peerId
      case chatId
      case maxId
      case perMessage
      case clear
      case expectedRevision
      case userId
      case previousAcknowledgement
      case optimisticRequestId
    }

    public init(
      peerId: Peer,
      chatId: Int64,
      maxId: Int64,
      clear: Bool,
      expectedRevision: Int64,
      userId: Int64,
      previousAcknowledgement: Acknowledgement?,
      optimisticRequestId: UUID
    ) {
      self.peerId = peerId
      self.chatId = chatId
      self.maxId = maxId
      perMessage = true
      self.clear = clear
      self.expectedRevision = expectedRevision
      self.userId = userId
      self.previousAcknowledgement = previousAcknowledgement
      self.optimisticRequestId = optimisticRequestId
    }

    public init(from decoder: Decoder) throws {
      let values = try decoder.container(keyedBy: CodingKeys.self)
      peerId = try values.decode(Peer.self, forKey: .peerId)
      chatId = try values.decode(Int64.self, forKey: .chatId)
      maxId = try values.decode(Int64.self, forKey: .maxId)
      // A pre-upgrade journal entry observed a chat cursor, not an exact ACK.
      perMessage = try values.decodeIfPresent(Bool.self, forKey: .perMessage) ?? false
      clear = try values.decodeIfPresent(Bool.self, forKey: .clear) ?? false
      expectedRevision = try values.decodeIfPresent(Int64.self, forKey: .expectedRevision) ?? 0
      userId = try values.decodeIfPresent(Int64.self, forKey: .userId) ?? 0
      previousAcknowledgement = try values.decodeIfPresent(
        Acknowledgement.self,
        forKey: .previousAcknowledgement
      )
      optimisticRequestId = try values.decodeIfPresent(UUID.self, forKey: .optimisticRequestId) ?? UUID()
    }
  }

  public init(
    message: FullMessage,
    action: AcknowledgementAction,
    currentUserId: Int64? = Auth.shared.getCurrentUserId(),
    optimisticRequestId: UUID = UUID()
  ) {
    let userId = currentUserId ?? 0
    context = Context(
      peerId: message.peerId,
      chatId: message.chatId,
      maxId: message.message.messageId,
      clear: action.clear,
      expectedRevision: action.expectedRevision,
      userId: userId,
      previousAcknowledgement: message.acknowledgementState(for: userId),
      optimisticRequestId: optimisticRequestId
    )
  }

  public var executionKey: TransactionExecutionKey? { .chatMutation(chatID: context.chatId) }
  public var reconnectReplayPolicy: TransactionReconnectPolicy? { .replaySafe }

  public func optimistic() async {
    await optimistic(
      publisher: MessagesPublisher.shared,
      currentUserId: { Auth.shared.getCurrentUserId() },
      loadProfile: { [context] in
        try? await AppDatabase.shared.reader.read { db in
          try User.userInfoQuery().filter(Column("id") == context.userId).fetchOne(db)
        }
      }
    )
  }

  /// The runner checks the pending projection as soon as this returns, so the
  /// avatar is filled in afterwards: a reversal tapped during the profile read
  /// must not replace this request before it is admitted.
  func optimistic(
    publisher: MessagesPublisher,
    currentUserId: @escaping @Sendable () -> Int64?,
    loadProfile: @escaping @Sendable () async -> UserInfo?
  ) async {
    guard context.userId > 0, currentUserId() == context.userId else { return }
    let context = self.context
    let admitted = await MainActor.run {
      publisher.beginOptimisticAcknowledgement(
        requestId: context.optimisticRequestId,
        chatId: context.chatId,
        userId: context.userId,
        maxId: context.maxId,
        cleared: context.clear,
        replacingRevision: context.expectedRevision,
        peer: context.peerId,
        animated: true
      )
    }
    guard admitted, !context.clear else { return }

    // Enrichment applies only while this request is still the pending one.
    Task {
      let userInfo = await loadProfile()
      await MainActor.run {
        guard currentUserId() == context.userId else { return }
        publisher.enrichOptimisticAcknowledgement(
          requestId: context.optimisticRequestId,
          chatId: context.chatId,
          messageId: context.maxId,
          userId: context.userId,
          userInfo: userInfo,
          peer: context.peerId,
          animated: false
        )
      }
    }
  }

  public func validateOptimisticState() async -> Bool {
    await MainActor.run {
      MessagesPublisher.shared.hasOptimisticAcknowledgement(
        requestId: context.optimisticRequestId,
        chatId: context.chatId,
        messageId: context.maxId,
        userId: context.userId
      )
    }
  }

  /// A reversal can be tapped before its predecessor has a server revision.
  /// The chat mutation queue applies that predecessor first. Resolve the token
  /// once, then journal the prepared revision before dispatch, including retries.
  public func preparingForDispatch() async throws(TransactionExecutionError) -> any Transaction2 {
    guard context.perMessage, context.expectedRevision < 0 else { return self }
    do {
      return try await AppDatabase.shared.reader.read { db in try resolvingReversal(db) }
    } catch { throw .invalid }
  }

  func resolvingReversal(_ db: Database) throws -> Self {
    guard context.perMessage, context.expectedRevision < 0 else { return self }
    var prepared = self
    let row = try canonicalAcknowledgement(db)
    prepared.context.previousAcknowledgement = row
    prepared.context.expectedRevision = row?.revision ?? 0
    return prepared
  }

  public func input(from context: Context) -> InlineProtocol.RpcCall.OneOf_Input? {
    guard context.expectedRevision >= 0 else { return nil }
    return .acknowledgeMessages(.with {
      $0.peerID = context.peerId.toInputPeer()
      if context.perMessage {
        $0.messageID = context.maxId
      } else {
        $0.maxID = context.maxId
      }
      $0.clear = context.clear
      $0.expectedRevision = context.expectedRevision
    })
  }

  public func apply(_ result: RpcResult.OneOf_Result?) async throws(TransactionExecutionError) {
    guard case let .acknowledgeMessages(response) = result else { throw TransactionExecutionError.invalid }
    await Api.realtime.applyUpdatesAndWait(response.updates)
    var canonical = await loadCanonicalAcknowledgement()
    if let receipt = deferredReceipt(response, after: canonical?.acknowledgement) {
      // A sequence gap may have buffered our update. Apply just the keyed
      // receipt like an idempotent retry, leaving ordered replay in charge of
      // the sync position. A queued reversal needs the confirmed revision now.
      await Api.realtime.applyUpdatesAndWait([receipt])
      canonical = await loadCanonicalAcknowledgement()
    }
    // Always project the post-reducer row, including when a newer revision won.
    if let confirmed = canonical {
      await MainActor.run {
        guard Auth.shared.getCurrentUserId() == context.userId else { return }
        MessagesPublisher.shared.acknowledgementsChanged(
          [confirmed], peer: context.peerId, animated: true, confirming: context.optimisticRequestId
        )
      }
    } else {
      await restoreOptimisticProjection()
    }
  }

  func deferredReceipt(
    _ response: InlineProtocol.AcknowledgeMessagesResult, after current: Acknowledgement?
  ) -> InlineProtocol.Update? {
    guard context.perMessage, response.updates.count == 1, let update = response.updates.first,
          update.hasSeq, update.seq > 0, case let .acknowledgement(receipt) = update.update,
          receipt.chatID == context.chatId, receipt.userID == context.userId,
          receipt.hasMessageAck, receipt.messageAck.userID == context.userId,
          receipt.messageAck.messageID == context.maxId,
          receipt.messageAck.revision == Int64(update.seq),
          receipt.messageAck.revision > (current?.revision ?? 0) else { return nil }
    return .with { $0.update = .acknowledgement(receipt) }
  }

  public func failed(error: TransactionError2) async {
    Log.scoped("Transactions/Acknowledgement").error("Acknowledgement transaction failed", error: error)
    await restoreOptimisticProjection()
  }

  public func cancelled() async {
    await restoreOptimisticProjection()
  }

  public func commitOutcomeUnknown() async {
    Log.scoped("Transactions/Acknowledgement")
      .warning("Acknowledgement outcome unknown, restoring the last confirmed state")
    await restoreOptimisticProjection()
  }

  private func restoreOptimisticProjection() async {
    guard context.userId > 0 else { return }
    let canonical = await loadCanonicalAcknowledgement()
    let fallback = context.previousAcknowledgement.flatMap { row -> FullAcknowledgement? in
      guard row.maxId == context.maxId, !row.isOptimisticProjection else { return nil }
      return FullAcknowledgement(acknowledgement: row)
    }
    let previous = canonical ?? fallback
    await MainActor.run {
      MessagesPublisher.shared.restoreOptimisticAcknowledgement(
        requestId: context.optimisticRequestId,
        chatId: context.chatId,
        messageId: context.maxId,
        userId: context.userId,
        previous: previous,
        peer: context.peerId,
        animated: true
      )
    }
  }

  private func canonicalAcknowledgement(_ db: Database) throws -> Acknowledgement? {
    try Acknowledgement
      .filter(Acknowledgement.Columns.chatId == context.chatId
        && Acknowledgement.Columns.maxId == context.maxId
        && Acknowledgement.Columns.userId == context.userId)
      .fetchOne(db)
  }

  private func loadCanonicalAcknowledgement() async -> FullAcknowledgement? {
    try? await AppDatabase.shared.reader.read { db in
      guard let acknowledgement = try canonicalAcknowledgement(db) else { return nil }
      let userInfo = try User.userInfoQuery()
        .filter(Column("id") == context.userId)
        .fetchOne(db)
      return FullAcknowledgement(acknowledgement: acknowledgement, userInfo: userInfo)
    }
  }
}

extension AcknowledgeMessagesTransaction: Codable {
  enum CodingKeys: String, CodingKey { case context }
}

public extension Transaction2 where Self == AcknowledgeMessagesTransaction {
  static func acknowledgeMessages(
    message: FullMessage,
    action: AcknowledgementAction
  ) -> AcknowledgeMessagesTransaction {
    AcknowledgeMessagesTransaction(message: message, action: action)
  }
}
