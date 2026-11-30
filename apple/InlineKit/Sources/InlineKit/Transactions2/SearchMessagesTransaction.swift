import Foundation
import GRDB
import InlineProtocol
import Logger
import RealtimeV2

public struct SearchMessagesTransaction: Transaction2 {
  /// Private
  private var log = Log.scoped("Transactions/SearchMessages")

  // Properties
  public var method: InlineProtocol.Method = .searchMessages
  public var context: Context
  public var type: TransactionKindType = .query()

  public struct Context: Sendable, Codable {
    public var peer: Peer
    public var queries: [String]
    public var offsetID: Int64?
    public var limit: Int32?
    public var filter: InlineProtocol.SearchMessagesFilter?
    public var admissionToken: HistoryPageAdmissionToken?

    enum CodingKeys: String, CodingKey {
      case peer
      case queries
      case offsetID
      case limit
      case filterRawValue
      case admissionToken
    }

    public init(
      peer: Peer,
      queries: [String],
      offsetID: Int64? = nil,
      limit: Int32? = nil,
      filter: InlineProtocol.SearchMessagesFilter? = nil
    ) {
      self.peer = peer
      self.queries = queries
      self.offsetID = offsetID
      self.limit = limit
      self.filter = filter
    }

    public init(from decoder: Decoder) throws {
      let container = try decoder.container(keyedBy: CodingKeys.self)
      peer = try container.decode(Peer.self, forKey: .peer)
      queries = try container.decode([String].self, forKey: .queries)
      offsetID = try container.decodeIfPresent(Int64.self, forKey: .offsetID)
      limit = try container.decodeIfPresent(Int32.self, forKey: .limit)
      let rawValue = try container.decodeIfPresent(Int.self, forKey: .filterRawValue)
      filter = rawValue.flatMap { InlineProtocol.SearchMessagesFilter(rawValue: $0) }
      admissionToken = try container.decodeIfPresent(HistoryPageAdmissionToken.self, forKey: .admissionToken)
    }

    public func encode(to encoder: Encoder) throws {
      var container = encoder.container(keyedBy: CodingKeys.self)
      try container.encode(peer, forKey: .peer)
      try container.encode(queries, forKey: .queries)
      try container.encodeIfPresent(offsetID, forKey: .offsetID)
      try container.encodeIfPresent(limit, forKey: .limit)
      try container.encodeIfPresent(admissionToken, forKey: .admissionToken)
      if let filter {
        try container.encode(filter.rawValue, forKey: .filterRawValue)
      }
    }
  }

  public init(
    peer: Peer,
    queries: [String],
    offsetID: Int64? = nil,
    limit: Int32? = nil,
    filter: InlineProtocol.SearchMessagesFilter? = nil
  ) {
    context = Context(peer: peer, queries: queries, offsetID: offsetID, limit: limit, filter: filter)
  }

  public var historyReadChatID: Int64? {
    context.admissionToken?.chatId
  }

  public var historyReadBucket: BucketKey? {
    .chat(peer: context.peer.toHistoryProtocolPeer())
  }

  public func preparingForDispatch() async throws(TransactionExecutionError) -> any Transaction2 {
    do {
      var prepared = self
      let admission = try await AppDatabase.shared.dbWriter.write { db in
        let peer = try HistoryPageAdmissionToken.canonicalPeer(db, peer: context.peer)
        return try (peer, HistoryPageAdmissionToken.capture(db, peer: peer))
      }
      prepared.context.peer = admission.0
      prepared.context.admissionToken = admission.1
      return prepared
    } catch HistoryPageAdmissionError.missingChat { throw .historyUnavailable }
    catch {
      // Reported as "invalid" by failed(error:); say why here, or the cause is lost.
      log.error("Failed to prepare a message search", error: error)
      throw .invalid
    }
  }

  public func input(from context: Context) -> InlineProtocol.RpcCall.OneOf_Input? {
    .searchMessages(.with {
      $0.peerID = context.peer.toInputPeer()
      $0.queries = context.queries

      if let offsetID = context.offsetID {
        $0.offsetID = offsetID
      }

      if let limit = context.limit {
        $0.limit = limit
      }

      if let filter = context.filter {
        $0.filter = filter
      }
    })
  }

  enum CodingKeys: String, CodingKey {
    case context
  }

  // MARK: - Transaction Methods

  public func optimistic() async {
    log.debug("SearchMessages transaction - no optimistic updates")
  }

  public func apply(_ result: RpcResult.OneOf_Result?) async throws(TransactionExecutionError) {
    guard case let .searchMessages(response) = result else {
      log.error("Message search got a result of another kind")
      throw TransactionExecutionError.invalid
    }

    let peerId = context.peer

    do {
      _ = try await AppDatabase.shared.dbWriter.write { db in
        try Self.apply(response, context: context, db: db)
      }

      Task.detached(priority: .userInitiated) { @MainActor in
        MessagesPublisher.shared.messagesReload(peer: peerId, animated: false)
      }

      log.trace("searchMessages saved")
    } catch HistoryPageAdmissionError.stale {
      throw .staleHistory
    } catch HistoryPageAdmissionError.unavailable {
      throw .historyUnavailable
    } catch {
      log.error("Failed to save search messages", error: error)
      throw TransactionExecutionError.invalid
    }
  }

  public static func apply(_ response: InlineProtocol.SearchMessagesResult, context: Context, db: Database) throws {
    var context = context
    context.peer = try HistoryPageAdmissionToken.canonicalPeer(db, peer: context.peer)

    let chatID = try HistoryPageAdmissionToken.resolveChatId(db, peer: context.peer)
    guard let token = context.admissionToken else { throw HistoryPageAdmissionError.stale }
    try token.validateSnapshot(db, peer: context.peer, seq: response.hasSeq ? response.seq : nil)
    guard let scope = MessageHistoryScope(filter: context.filter) else { throw HistoryPageAdmissionError.malformedPage }
    let limit = Int(context.limit ?? 50)
    guard 1 ... 100 ~= limit, response.messages.count <= limit else { throw HistoryPageAdmissionError.malformedPage }
    if let offset = context.offsetID {
      guard 1 ... MessageHistoryHole.positiveMessageIDMax ~= offset,
            response.messages.allSatisfy({ $0.id < offset }) else { throw HistoryPageAdmissionError.malformedPage }
    }
    try HistoryPageReducer.validateMessages(response.messages, chatId: chatID, peer: context.peer, scope: scope)
    _ = try HistoryPageReducer.save(response.messages, db: db)
    // Text search is a projection, never proof of interval-wide tag membership.
    guard scope != .timeline, context.queries.allSatisfy({ $0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty })
    else { return }
    let upper = context.offsetID.map { $0 - 1 } ?? MessageHistoryHole.positiveMessageIDMax
    let lower = response.messages.count < limit ? 1 : response.messages.last?.id ?? 1
    guard lower <= upper else { return }
    try HistoryPageReducer.admitCoverage(
      [lower ... upper], messages: response.messages, chatId: chatID, scope: scope,
      token: token, db: db
    )
  }

  public func failed(error: TransactionError2) async {
    log.error("Failed to search messages", error: error)
  }

  public func cancelled() async {
    log.debug("Cancelled search messages transaction")
  }
}

// MARK: - Helper

public extension Transaction2 where Self == SearchMessagesTransaction {
  static func searchMessages(
    peer: Peer,
    queries: [String],
    offsetID: Int64? = nil,
    limit: Int32? = nil,
    filter: InlineProtocol.SearchMessagesFilter? = nil
  ) -> SearchMessagesTransaction {
    SearchMessagesTransaction(
      peer: peer,
      queries: queries,
      offsetID: offsetID,
      limit: limit,
      filter: filter
    )
  }
}
