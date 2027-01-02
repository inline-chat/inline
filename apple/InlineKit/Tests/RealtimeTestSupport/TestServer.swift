import AsyncAlgorithms
import Foundation
import InlineProtocol
import RealtimeV2

/// An Inline server in memory, on the far side of a transport.
///
/// It keeps each bucket's updates and answers sync from them. A test says what
/// any other method answers.
public actor TestServer: Transport {
  public enum Carrier: Sendable {
    /// The client introduces itself with its token.
    case v2
    /// The connection is signed in once it is open.
    case v3
  }

  public enum Reply: Sendable {
    case result(RpcResult.OneOf_Result?)
    case error(RpcError)
    /// The carrier says the call may have run.
    case unknown
    /// The carrier says the call did not run.
    case rejected
    /// Nothing comes.
    case nothing
  }

  public typealias Handler = @Sendable (RpcCall) async -> Reply?

  public nonisolated let events = AsyncChannel<TransportEvent>()

  // What it does.
  public var carrier: Carrier
  /// Whether a connection that is tried works out.
  public var isReachable: Bool
  private var handler: Handler
  public private(set) var updates: [BucketKey: [Update]] = [:]
  private let replayLimit: Int

  // What it saw.
  public private(set) var starts = 0
  public private(set) var stops = 0
  public private(set) var calls: [RpcCall] = []
  public private(set) var messageIDs: [UInt64] = []
  public private(set) var tokens: [String] = []
  public private(set) var isConnected = false

  /// Events leave in order and never hold back who causes them.
  private let outbox: AsyncStream<TransportEvent>.Continuation
  private var delivery: Task<Void, Never>?
  private var messageID: UInt64 = 0

  /// What `history` holds is there before anyone can connect. What a test
  /// writes later may come after a client asked what is new.
  public init(
    _ carrier: Carrier = .v2,
    history: [BucketKey: [Update.OneOf_Update]] = [:],
    replayLimit: Int = 1000,
    isReachable: Bool = true,
    handler: @escaping Handler = { _ in nil }
  ) {
    self.carrier = carrier
    updates = history.mapValues { bodies in
      bodies.enumerated().map { Self.update($1, seq: $0 + 1) }
    }
    self.replayLimit = replayLimit
    self.isReachable = isReachable
    self.handler = handler
    let (stream, continuation) = AsyncStream.makeStream(of: TransportEvent.self)
    outbox = continuation
    delivery = Task { [events] in
      for await event in stream { await events.send(event) }
    }
  }

  deinit {
    outbox.finish()
    events.finish()
  }

  public func answer(_ handler: @escaping Handler) { self.handler = handler }
  public func setReachable(_ value: Bool) { isReachable = value }
  public func methods() -> [InlineProtocol.Method] { calls.map(\.method) }
  public func count(of method: InlineProtocol.Method) -> Int { calls.count { $0.method == method } }

  // MARK: - Transport

  public func isApplicationAuthenticatedOnConnect() -> Bool { carrier == .v3 }

  public func start() {
    guard !isConnected else { return }
    starts += 1
    emit(.connecting)
    guard isReachable else { return }
    isConnected = true
    emit(.connected)
  }

  public func stop() {
    stops += 1
    guard isConnected else { return }
    isConnected = false
    emit(.disconnected(errorDescription: "stopped"))
  }

  /// The network goes away.
  public func drop() {
    guard isConnected else { return }
    isConnected = false
    emit(.disconnected(errorDescription: "dropped"))
  }

  public func emit(_ event: TransportEvent) { outbox.yield(event) }

  public func emit(_ body: ServerProtocolMessage.OneOf_Body) {
    messageID += 1
    let id = messageID
    emit(.message(.with {
      $0.id = id
      $0.body = body
    }))
  }

  public func send(_ message: ClientMessage) async throws {
    guard isConnected else { throw TransportError.notConnected }
    switch message.body {
    case let .connectionInit(value):
      tokens.append(value.token)
      emit(.connectionOpen(.init()))
    case let .ping(ping):
      emit(.pong(.with { $0.nonce = ping.nonce }))
    case let .rpcCall(call):
      calls.append(call)
      messageIDs.append(message.id)
      Task { await self.reply(to: call, message.id) }
    default:
      break
    }
  }

  private func reply(to call: RpcCall, _ id: UInt64) async {
    let connection = starts
    let reply = await handler(call) ?? syncReply(to: call)
    // An answer goes down the connection that asked.
    guard isConnected, connection == starts else { return }
    switch reply {
    case let .result(result):
      emit(.rpcResult(.with {
        $0.reqMsgID = id
        $0.result = result
      }))
    case var .error(error):
      error.reqMsgID = id
      emit(.rpcError(error))
    case .unknown:
      emit(.rpcCommitOutcomeUnknown(msgId: id))
    case .rejected:
      emit(.rpcRejectedBeforeExecution(msgId: id))
    case .nothing:
      break
    }
  }

  // MARK: - Sync

  private static func update(_ body: Update.OneOf_Update, seq: Int) -> Update {
    .with {
      $0.seq = Int32(seq)
      $0.date = 1_800_000_000
      $0.update = body
    }
  }

  /// Adds an update to a bucket, and sends it if anyone is connected.
  @discardableResult
  public func write(_ bucket: BucketKey, _ body: Update.OneOf_Update, push: Bool = true) -> Update {
    let update = Self.update(body, seq: updates[bucket, default: []].count + 1)
    updates[bucket, default: []].append(update)
    if push { self.push([update]) }
    return update
  }

  public func push(_ updates: [Update]) {
    guard isConnected else { return }
    emit(.message(.with { $0.payload = .update(.with { $0.updates = updates }) }))
  }

  private func syncReply(to call: RpcCall) -> Reply {
    switch call.input {
    case let .getUpdatesState(input):
      let hints = input.hasDate ? updates.compactMap { key, log in
        (log.last?.date ?? 0) >= input.date ? hint(key, log.count) : nil
      } : []
      if !hints.isEmpty { push(hints) }
      let head = updates[.user]?.count ?? 0
      return .result(.getUpdatesState(.with {
        $0.date = 1_800_000_100
        $0.updatesFound = !hints.isEmpty
        $0.seq = Int32(head)
      }))
    case let .getUpdates(input):
      return .result(.getUpdates(page(input)))
    default:
      return .result(nil)
    }
  }

  private func page(_ input: GetUpdatesInput) -> GetUpdatesResult {
    let log = updates[BucketKey(input.bucket)] ?? []
    let start = Int(input.startSeq)
    guard log.count - start <= replayLimit else {
      return .with {
        $0.seq = Int64(log.count)
        $0.date = log.last?.date ?? 0
        $0.final = true
        $0.resultType = .tooLong
      }
    }
    // Never less than what was asked for, even if this server has less.
    var end = max(start, min(log.count, start + max(1, Int(input.limit))))
    if input.seqEnd > 0 { end = min(end, max(start, Int(input.seqEnd))) }
    let slice = start < end ? Array(log[start ..< end]) : []
    return .with {
      $0.updates = slice
      $0.seq = Int64(end)
      $0.date = slice.last?.date ?? log.last?.date ?? 0
      $0.final = end >= log.count
      $0.resultType = slice.isEmpty ? .empty : .slice
    }
  }

  private func hint(_ key: BucketKey, _ head: Int) -> Update? {
    switch key {
    case .user: nil
    case let .space(id):
      .with { $0.spaceHasNewUpdates = .with { $0.spaceID = id; $0.updateSeq = Int32(head) } }
    case let .chat(peer):
      .with { $0.chatHasNewUpdates = .with {
        $0.chatID = peer.chat.chatID
        $0.peerID = peer
        $0.updateSeq = Int32(head)
      } }
    }
  }
}

public extension BucketKey {
  static func chat(_ id: Int64) -> BucketKey { .chat(peer: .with { $0.chat.chatID = id }) }

  init(_ bucket: UpdateBucket) {
    switch bucket.type {
    case let .space(space): self = .space(id: space.spaceID)
    case let .chat(chat):
      switch chat.peerID.type {
      case let .user(user): self = .chat(peer: .with { $0.user.userID = user.userID })
      case let .chat(chat): self = .chat(chat.chatID)
      default: self = .user
      }
    default: self = .user
    }
  }
}

public extension Update.OneOf_Update {
  /// A message in a thread, which goes to that thread's bucket.
  static func message(_ id: Int64, in chatID: Int64) -> Self {
    .newMessage(.with {
      $0.message = .with {
        $0.id = id
        $0.chatID = chatID
        $0.fromID = 2
        $0.peerID.chat.chatID = chatID
      }
    })
  }
}
