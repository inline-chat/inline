import Foundation
import InlineProtocol
import RealtimeCore

/// Between the core's calls and a transport's messages: message IDs, which call
/// a message carries, and how a transport says it has a request.
///
/// Every call the core sends comes back once, as answered, refused or released,
/// unless the core forgot it first. These transports do not keep calls across
/// links, so all of them are released when a link ends.
struct Wire {
  struct Outgoing: Sendable {
    var message: ClientMessage
    var call: CallID?

    /// It carries a piece of a file.
    var isTransfer: Bool {
      if case let .rpcCall(call) = message.body {
        InlineProtocolTransferMethods.methods.contains(call.method)
      } else { false }
    }
  }

  /// A request of sync: for a bucket's updates, or for which buckets have any.
  struct SyncRead {
    var bucket: RealtimeCore.BucketKey?

    init?(_ request: RpcCall) {
      switch request.input {
      case .getUpdatesState: break
      case let .getUpdates(input): bucket = RealtimeCore.BucketKey(input.bucket)
      default: return nil
      }
    }
  }

  private struct Held {
    var message: UInt64
    var syncRead: SyncRead?
    /// Its bytes were given to the transport.
    var transmitted = false
  }

  /// The attempt the transport's events belong to, until it ends.
  private(set) var attempt: Attempt?
  private var hasStarted = false
  /// The transport acknowledges requests by itself.
  private var acknowledges = false
  private var isOpen = false
  private var held: [CallID: Held] = [:]
  private var calls: [UInt64: CallID] = [:]

  /// Without acknowledgements, a ping sent right behind requests stands in: its
  /// pong says the server has read them.
  private var unprobed: [CallID] = []
  private var probe: (nonce: UInt64, calls: [CallID])?
  private var pings: Set<UInt64> = []

  private var messageSeq: UInt32 = 0
  private var lastSecond: UInt32 = 0
  private var idsInSecond: UInt32 = 0

  // MARK: - Links

  mutating func begin(_ attempt: Attempt) {
    self.attempt = attempt
    hasStarted = false
    isOpen = false
  }

  /// Whether an event is about the current attempt. The end of the one before
  /// may arrive after this one was begun, but always before its first own event.
  mutating func belongs(_ event: TransportEvent) -> Bool {
    guard attempt != nil else { return false }
    switch event {
    case .connecting, .connected: hasStarted = true
    default: break
    }
    return hasStarted
  }

  mutating func opened(acknowledges: Bool) {
    self.acknowledges = acknowledges
    isOpen = true
  }

  /// The link is gone, and with it every call it had.
  mutating func ended() -> [(CallID, transmitted: Bool)] {
    let released = held.map { ($0.key, transmitted: $0.value.transmitted) }.sorted { $0.0 < $1.0 }
    attempt = nil
    held.removeAll()
    calls.removeAll()
    unprobed.removeAll()
    pings.removeAll()
    probe = nil
    isOpen = false
    return released
  }

  // MARK: - Calls

  mutating func send(_ call: CallID, _ request: RpcCall) -> Outgoing {
    let message = wrap(.rpcCall(request))
    held[call] = Held(message: message.id, syncRead: SyncRead(request))
    calls[message.id] = call
    return Outgoing(message: message, call: call)
  }

  mutating func forget(_ call: CallID) {
    if let old = held.removeValue(forKey: call) { calls[old.message] = nil }
  }

  /// Whether the message is still wanted; from now on its bytes may have left.
  mutating func transmits(_ out: Outgoing) -> Bool {
    guard let call = out.call else { return isOpen || out.message.isConnectionInit }
    guard held[call]?.message == out.message.id else { return false }
    held[call]!.transmitted = true
    if !acknowledges { unprobed.append(call) }
    return true
  }

  /// The call a message carried, which ends here.
  mutating func take(_ message: UInt64) -> CallID? {
    guard let call = calls.removeValue(forKey: message) else { return nil }
    held[call] = nil
    return call
  }

  func call(for message: UInt64) -> CallID? {
    calls[message]
  }

  func syncRead(_ message: UInt64) -> SyncRead? {
    calls[message].flatMap { held[$0]?.syncRead }
  }

  // MARK: - Pings

  mutating func ping() -> Outgoing {
    let nonce = UInt64.random(in: .min ... .max)
    pings.insert(nonce)
    return Outgoing(message: wrap(.ping(.with { $0.nonce = nonce })))
  }

  /// A ping to send behind the latest requests, if none is on its way.
  mutating func probeIfNeeded() -> Outgoing? {
    guard isOpen, probe == nil, !unprobed.isEmpty else { return nil }
    let nonce = UInt64.random(in: .min ... .max)
    probe = (nonce, unprobed)
    unprobed = []
    return Outgoing(message: wrap(.ping(.with { $0.nonce = nonce })))
  }

  enum Pong {
    /// The answer to a ping the core asked for.
    case ping
    /// The server has these calls.
    case acknowledged([CallID])
    case unknown
  }

  mutating func pong(_ nonce: UInt64) -> Pong {
    if pings.remove(nonce) != nil { return .ping }
    guard let probe, probe.nonce == nonce else { return .unknown }
    self.probe = nil
    return .acknowledged(probe.calls)
  }

  // MARK: - Messages

  mutating func wrap(_ body: ClientMessage.OneOf_Body) -> ClientMessage {
    messageSeq &+= 1
    return .with {
      $0.id = nextMessageID()
      $0.seq = messageSeq
      $0.body = body
    }
  }

  /// Unique and increasing: seconds since 2025 above a counter.
  private mutating func nextMessageID() -> UInt64 {
    let second = UInt32(max(0, Date().timeIntervalSince1970 - 1_735_689_600))
    if second > lastSecond {
      lastSecond = second
      idsInSecond = 0
    } else {
      idsInSecond &+= 1
    }
    return UInt64(lastSecond) << 32 | UInt64(idsInSecond)
  }
}

private extension ClientMessage {
  var isConnectionInit: Bool {
    if case .connectionInit = body { true } else { false }
  }
}
