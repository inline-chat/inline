import Auth
import Foundation
import InlineProtocol
import Logger
import RealtimeCore

/// The transport, driven one command at a time and read as it comes.
extension AccountSession {
  // MARK: - What the core asks for

  func openLink(_ attempt: Attempt) {
    if let stuck = health.opening(at: now) { report(stuck) }
    addLinkJob { await $0.start(attempt) }
  }

  /// One start or stop of the transport at a time.
  private func addLinkJob(_ job: @escaping @Sendable (AccountSession) async -> Void) {
    pendingLinkJobs += 1
    links.add { [weak self] in
      guard let self else { return }
      await job(self)
      await finishedLinkJob()
    }
  }

  private func finishedLinkJob() {
    pendingLinkJobs -= 1
  }

  private func report(_ stuck: LinkHealth.Stuck) {
    log.error(
      "Cannot connect for \(stuck.milliseconds / 1000) s attempts=\(stuck.attempts) last_end=\(stuck.reason) " +
        "cause=\(stuck.cause) protocol=\(RealtimeTelemetryContext.protocolName ?? "none") " +
        "pending_link_jobs=\(pendingLinkJobs) queued=\(work.count + submissions.count)",
      error: SessionTrouble(privacySafeErrorCategory: "realtime:stuck:\(stuck.reason)")
    )
  }

  private func start(_ attempt: Attempt) {
    guard !hasEnded else { return }
    // A connection is made with whatever credentials are stored. This session
    // must never use another account's.
    guard ownsCredentials else { return handle(.closed(attempt, .error)) }
    wire.begin(attempt)
    // Opening may take as long as it likes: closing must not wait for it.
    starting = Task { [transport = dependencies.transport] in await transport.start() }
  }

  /// The stored sign-in is still this account's.
  var ownsCredentials: Bool {
    dependencies.auth.userId() == owner.accountID && !dependencies.auth.hasPendingAccountTransition()
  }

  func closeLink(_ reason: CloseReason) {
    health.closed(reason, at: now)
    stopTransport()
    release(wire.ended())
  }

  private func stopTransport() {
    addLinkJob { await $0.stop() }
  }

  func stop() async {
    starting?.cancel()
    await dependencies.transport.stop()
    guard let starting else { return }
    self.starting = nil
    // A start that had not begun yet may have run after that stop.
    await starting.value
    await dependencies.transport.stop()
  }

  func send(_ call: CallID, _ request: RpcCall) {
    if case let .getUpdates(input) = request.input, input.startSeq == 0,
       let bucket = RealtimeCore.BucketKey(input.bucket), bucket != .user
    {
      return sendFencedRead(call, request, bucket)
    }
    deliver(wire.send(call, request))
  }

  /// A bucket read from its start may be one that is being removed right now.
  /// Its first page says which removals it knows of, so the store can tell.
  private func sendFencedRead(_ call: CallID, _ request: RpcCall, _ bucket: RealtimeCore.BucketKey) {
    let message = wire.send(call, request)
    run { session in
      let revision = try? await session.dependencies.syncStorage.getRemovalRevision()
      await session.sendFenced(message, bucket, revision)
    }
  }

  private func sendFenced(_ message: Wire.Outgoing, _ bucket: RealtimeCore.BucketKey, _ revision: Int64?) {
    guard let revision else {
      // Nothing would show that the page is of something removed since.
      if let call = wire.take(message.message.id) { handle(.refused(call)) }
      return
    }
    removalRevisions[bucket] = revision
    deliver(message)
  }

  func deliver(_ message: Wire.Outgoing) {
    if message.isTransfer {
      // Files have their own socket: their bytes never hold back a message.
      Task { await write(message) }
    } else {
      outgoing.add { [weak self] in await self?.write(message) }
    }
  }

  private func write(_ message: Wire.Outgoing) async {
    guard wire.transmits(message), let attempt = wire.attempt else { return }
    // A piece of a file takes as long as the line needs, usually on a socket of
    // its own: that it has no answer yet says nothing about this link.
    if message.isTransfer, let call = message.call { handle(.acked(call)) }
    do {
      try await dependencies.transport.send(message.message)
      if message.isTransfer { handle(.progress(attempt)) }
      if let probe = wire.probeIfNeeded() { deliver(probe) }
    } catch TransportError.capacityExceeded {
      if let call = wire.take(message.message.id) { handle(.refused(call)) }
    } catch {
      let untouched = if case TransportError.notConnected = error { true } else { false }
      if untouched, let call = wire.take(message.message.id) {
        // First the link, so the call is not given to it again.
        lost(attempt, .error, cause: "\(error)")
        handle(.released(call, transmitted: false))
      } else {
        lost(attempt, .error, cause: "\(error)")
      }
    }
  }

  /// The link ended by itself.
  private func lost(_ attempt: Attempt, _ close: LinkClose, cause: String?) {
    guard wire.attempt == attempt else { return }
    health.closed(close, cause: cause, at: now)
    // The transport may not have noticed, and the next attempt starts from
    // nothing.
    stopTransport()
    handle(.closed(attempt, close))
    release(wire.ended())
  }

  private func release(_ calls: [(CallID, transmitted: Bool)]) {
    for (call, transmitted) in calls {
      handle(.released(call, transmitted: transmitted))
    }
  }

  // MARK: - What the transport says

  func receive(_ event: TransportEvent) async {
    guard !hasEnded, let attempt = wire.attempt, wire.belongs(event) else { return }
    switch event {
    case .connecting:
      handle(.progress(attempt))
    case .connected:
      if await dependencies.transport.isApplicationAuthenticatedOnConnect() {
        guard wire.attempt == attempt else { return }
        opened(attempt, acknowledges: true)
      } else {
        await introduce(attempt)
      }
    case let .disconnected(cause):
      lost(attempt, .error, cause: cause)
    case let .message(message):
      handle(.heard(attempt))
      await receive(message, attempt)
    case let .rpcCommitOutcomeUnknown(message):
      handle(.heard(attempt))
      if let call = wire.take(message) { handle(.released(call, transmitted: true)) }
    case let .rpcRejectedBeforeExecution(message):
      handle(.heard(attempt))
      if let call = wire.take(message) { handle(.refused(call)) }
    case let .authInvalidated(receipt):
      await dependencies.received(.authInvalidated(receipt))
    case .transportPreference:
      break
    }
  }

  /// A reply to a file call, which skips whatever else is on its way.
  func receiveTransferReply(_ message: ServerProtocolMessage) -> Bool {
    let (id, answer): (UInt64, Answer)
    switch message.body {
    case let .rpcResult(result): (id, answer) = (result.reqMsgID, .result(result))
    case let .rpcError(error): (id, answer) = (error.reqMsgID, .error(error))
    default: return false
    }
    guard !hasEnded, let call = wire.take(id) else { return false }
    handle(.answered(call, answer))
    return true
  }

  private func receive(_ message: ServerProtocolMessage, _ attempt: Attempt) async {
    switch message.body {
    case .connectionOpen:
      opened(attempt, acknowledges: false)
    case let .rpcResult(result):
      if let read = wire.syncRead(result.reqMsgID) { syncHealth.fetched(read.bucket) }
      if let call = wire.take(result.reqMsgID) { handle(.answered(call, .result(result))) }
    case let .rpcError(error):
      if let read = wire.syncRead(error.reqMsgID) {
        syncHealth.refused(read.bucket, TransactionError.rpcError(error).privacySafeErrorCategory)
      }
      if let call = wire.take(error.reqMsgID) { handle(.answered(call, .error(error))) }
    case let .ack(ack):
      if let call = wire.call(for: ack.msgID) { handle(.acked(call)) }
    case let .pong(pong):
      switch wire.pong(pong.nonce) {
      case .ping: handle(.pong(attempt))
      case let .acknowledged(calls):
        for call in calls { handle(.acked(call)) }
        if let probe = wire.probeIfNeeded() { deliver(probe) }
      case .unknown: break
      }
    case let .message(message):
      switch message.payload {
      case let .update(payload): handle(.updates(payload.updates))
      case let .grid(event): await dependencies.received(.grid(event))
      default: break
      }
    case let .connectionError(error):
      await refused(error.reason, attempt)
    default:
      break
    }
  }

  private func opened(_ attempt: Attempt, acknowledges: Bool) {
    guard ownsCredentials else { return lost(attempt, .error, cause: "account_changed") }
    wire.opened(acknowledges: acknowledges)
    health.opened(at: now)
    // No server promises to run a chat's requests in the order they arrive yet.
    handle(.ready(attempt, ordered: false))
    handle(.heard(attempt))
    reconsiderHeldWork()
  }

  // MARK: - The V2 handshake

  /// Tells the server who this is; it answers with `connectionOpen`.
  private func introduce(_ attempt: Attempt) async {
    let auth = dependencies.auth
    if auth.token() == nil { await auth.refreshFromStorage() }
    guard wire.attempt == attempt else { return }
    // The receipt must name the exact token sent here, not whichever sign-in is
    // current when the server's refusal arrives.
    guard let token = auth.token() ?? (auth.inlineProtocolCredentials() == nil ? nil : ""),
          let receipt = try? auth.makeInvalidationReceipt(), auth.isCurrent(receipt)
    else {
      await dependencies.received(.unauthorized)
      return lost(attempt, .error, cause: "no_token")
    }
    invalidationReceipt = receipt
    handle(.progress(attempt))
    deliver(Wire.Outgoing(message: wire.wrap(.connectionInit(.with {
      $0.token = token
      $0.buildNumber = (Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String).flatMap(Int32.init) ?? 0
      $0.supportsWorking = true
      #if os(macOS)
      let version = ProcessInfo.processInfo.operatingSystemVersion
      $0.osVersion = "\(version.majorVersion).\(version.minorVersion).\(version.patchVersion)"
      #endif
      // Layer 2: a message's own updates do not come back to the session that sent it.
      $0.layer = 2
    }))))
  }

  private func refused(_ reason: ConnectionError.Reason, _ attempt: Attempt) async {
    log.error("The server refused the connection reason=\(reason)")
    switch reason {
    case .sessionRevoked:
      if let invalidationReceipt { await dependencies.received(.authInvalidated(invalidationReceipt)) }
    default:
      // Not knowing a token is no proof that the session was revoked.
      await dependencies.received(.unauthorized)
    }
    lost(attempt, .error, cause: "refused_\(reason)")
  }
}
