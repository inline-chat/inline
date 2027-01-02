import Auth
import Foundation
import InlineProtocol
import Logger
import RealtimeCore

/// The realtime client of one signed-in account, from sign-in to sign-out.
///
/// It drives ``ClientCore``: every event becomes one input, and whatever the
/// core asks for is started before anything else is let in. Nothing is awaited
/// in between, so a slow database or socket never holds back a pong, a result
/// or a change of network. Signing out ends the whole value; work that finishes
/// late finds nothing to change.
///
/// - `AccountSession.swift`: the loop, the clock, direct calls and waits.
/// - `AccountSession+Link.swift`: the transport.
/// - `AccountSession+Work.swift`: queued transactions.
/// - `AccountSession+Store.swift`: what sync writes.
/// - `AccountSession+Repair.swift`: the snapshots that rebuild a bucket.
/// - `LinkHealth.swift`, `SyncHealth.swift`: what is told about trouble.
actor AccountSession {
  struct Dependencies: Sendable {
    var transport: any Transport
    var auth: AuthHandle
    var applyUpdates: any ApplyUpdates
    var syncStorage: any SyncStorage
    var persistence: (any TransactionPersistenceHandler)?
    var blockerResolver: (any TransactionBlockerResolver)?
    /// The connection or the sync state changed.
    var statusChanged: @Sendable (CoreStatus) -> Void
    /// Events for the app rather than for the account's data.
    var received: @Sendable (LinkEvent) async -> Void
  }

  enum LinkEvent: Sendable {
    case grid(GridEvent)
    case authInvalidated(AuthInvalidationReceipt)
    /// There is no token to sign in with, or the server did not accept it.
    case unauthorized
  }

  enum Ending {
    /// The account is gone: its work is cancelled and forgotten.
    case signedOut
    /// The process ends: saved work belongs to the next launch.
    case terminating
  }

  /// The session whose own work is running. What that work asks of the client, it asks of this
  /// session: while one ends the client has no current session, and then it has the next one.
  @TaskLocal static var current: AccountSession?

  let owner: TransactionOwner
  let dependencies: Dependencies
  let log = Log.scoped("RealtimeV2.Session")

  var core: ClientCore
  private(set) var ending: Ending?
  var hasEnded: Bool { ending != nil }
  /// Nothing of it runs any more.
  private(set) var isOver = false

  // The loop.
  private let clock = ContinuousClock()
  private let started: ContinuousClock.Instant
  private var alarm: (at: Millis, task: Task<Void, Never>)?
  private var isPumping = false

  // The link.
  var wire = Wire()
  var health = LinkHealth()
  let links = SerialQueue()
  /// Starts and stops of the transport that have not returned.
  var pendingLinkJobs = 0
  var starting: Task<Void, Never>?
  let outgoing = SerialQueue()
  var invalidationReceipt: AuthInvalidationReceipt?

  // Direct calls and waits.
  private var callers: [CallID: CheckedContinuation<CallOutcome, Never>] = [:]
  private var waiters: [WaitID: CheckedContinuation<WaitEnd, Never>] = [:]
  /// Names a call before it exists, for its caller to cancel by.
  private var tickets: [Int: CallID] = [:]
  private var nextTicket = 0

  // Queued work.
  var submissions: [Submission] = []
  var hasRestoredWork = false
  var work: [ItemID: Work] = [:]
  var items: [TransactionId: ItemID] = [:]
  var satisfiedBlockers: Set<TransactionBlocker> = []
  var reconsidering = Reconsidering.idle
  let records = SerialQueue()

  // The store.
  let writes = SerialQueue()
  var removalRevisions: [RealtimeCore.BucketKey: Int64] = [:]
  var stats = SyncStats()
  var syncHealth = SyncHealth()

  // What was started and has not finished, for an orderly end.
  private var running = 0
  private var idleWaiters: [CheckedContinuation<Void, Never>] = []
  private var pauses: [UUID: Task<Void, Never>] = [:]

  /// `facts` is what is known about the app and the device now. Later changes are
  /// inputs.
  init(
    owner: TransactionOwner,
    config: CoreConfig,
    restored: RestoredState = RestoredState(),
    facts: [ClientCore.Input],
    dependencies: Dependencies
  ) {
    self.owner = owner
    self.dependencies = dependencies
    started = clock.now
    core = ClientCore(config: config, restored: restored, now: 0)
    for fact in facts { core.handle(fact, now: 0) }
  }

  func start() async {
    guard beginRunning() else { return }
    defer { finishedRunning() }
    pump()
    await Self.$current.withValue(self) { await restoreWork() }
  }

  /// Ends the account's client. Returns once nothing of it runs any more.
  func end(_ ending: Ending) async {
    guard !hasEnded else { return }
    self.ending = ending
    alarm?.task.cancel()
    alarm = nil
    dropCallers()
    await links.finish()
    for pause in pauses.values { pause.cancel() }
    await stop()
    await outgoing.finish()
    await writes.finish()
    // What the server already did is stored before the process ends: its saved
    // record goes too.
    for entry in work.values where ending != .terminating || entry.record.transaction.historyReadBucket != nil {
      entry.applying?.cancel()
    }
    while running > 0 {
      await withCheckedContinuation { idleWaiters.append($0) }
    }
    await Self.$current.withValue(self) { await endWork(ending) }
    await records.finish()
    isOver = true
  }

  private func dropCallers() {
    let (calls, waits) = (callers, waiters)
    callers.removeAll()
    waiters.removeAll()
    for call in calls.values { call.resume(returning: .cancelled(sent: true)) }
    for wait in waits.values { wait.resume(returning: .lost) }
    dropWorkCallers()
  }

  // MARK: - The loop

  var now: Millis {
    let elapsed = started.duration(to: clock.now).components
    return elapsed.seconds * 1000 + elapsed.attoseconds / 1_000_000_000_000_000
  }

  func handle(_ input: ClientCore.Input) {
    withCore { $0.handle(input, now: $1) }
  }

  /// One change to the core, then everything it asks for.
  @discardableResult
  func withCore<Value>(_ body: (inout ClientCore, Millis) -> Value) -> Value {
    let value = body(&core, now)
    pump()
    return value
  }

  func pump() {
    // Carrying out an output may change the core again; the drain that is
    // running takes what that adds.
    guard !isPumping, !hasEnded else { return }
    isPumping = true
    defer { isPumping = false }
    while true {
      let output = core.takeOutput()
      if case let .timeout(deadline) = output { return setAlarm(deadline) }
      carryOut(output)
    }
  }

  private func carryOut(_ output: ClientCore.Output) {
    switch output {
    case let .open(attempt): openLink(attempt)
    case let .close(_, reason): closeLink(reason)
    case .ping: deliver(wire.ping())
    case let .send(call, request): send(call, request)
    case let .forget(call): wire.forget(call)
    case let .finished(call, outcome): callers.removeValue(forKey: call)?.resume(returning: outcome)
    case let .store(id, write): store(id, write)
    case let .prepare(item): prepare(item)
    case let .apply(item, result): apply(item, result)
    case let .unsent(item): takeBack(item)
    case let .settled(item, settlement): settled(item, settlement)
    case let .reached(wait, end): waiters.removeValue(forKey: wait)?.resume(returning: end)
    case let .status(status):
      switch status.link {
      case .online where !status.isCatchingUp:
        health.caughtUp(at: now, hasEverything: !syncHealth.isStuck && !core.positions.contains(where: \.needsFetch))
      case .idle: health.paused(isWanted: false)
      case .waitingForNetwork: health.paused(isWanted: true)
      default: break
      }
      dependencies.statusChanged(status)
    case let .problem(bucket, problem): note(problem, bucket)
    case .timeout: break
    }
  }

  private func setAlarm(_ deadline: Millis?) {
    guard let deadline else {
      alarm?.task.cancel()
      alarm = nil
      return
    }
    // An alarm that rings early costs one look at the core. Setting a new one
    // for every input would cost more.
    if let alarm, alarm.at <= deadline { return }
    alarm?.task.cancel()
    let instant = started + .milliseconds(deadline)
    alarm = (deadline, Task { [weak self, clock] in
      try? await clock.sleep(until: instant)
      if !Task.isCancelled { await self?.ring() }
    })
  }

  private func ring() {
    alarm = nil
    handle(.timeout)
  }

  /// Starts something that takes time. The session's end waits for it.
  @discardableResult
  func run(_ operation: @escaping @Sendable (AccountSession) async -> Void) -> Task<Void, Never> {
    running += 1
    return Task {
      await Self.$current.withValue(self) { await operation(self) }
      finishedRunning()
    }
  }

  /// Waits, at most until the session ends.
  func pause(_ duration: Duration) async {
    guard !hasEnded else { return }
    let id = UUID(), pause = Task { _ = try? await Task.sleep(for: duration) }
    pauses[id] = pause
    await pause.value
    pauses[id] = nil
  }

  /// The end also waits for work a caller does on its own; false once it has
  /// begun.
  func beginRunning() -> Bool {
    guard !hasEnded else { return false }
    running += 1
    return true
  }

  func finishedRunning() {
    running -= 1
    guard running == 0 else { return }
    let waiting = idleWaiters
    idleWaiters.removeAll()
    for waiter in waiting { waiter.resume() }
  }

  // MARK: - Direct calls and waits

  /// Makes a call and waits for its end.
  func call(_ request: RpcCall, _ options: CallOptions) async -> CallOutcome {
    guard !hasEnded else { return .cancelled(sent: false) }
    nextTicket += 1
    let ticket = nextTicket
    defer { tickets[ticket] = nil }
    return await withTaskCancellationHandler {
      await withCheckedContinuation { continuation in
        let id = core.call(request, options, now: now)
        // Before the drain: the call may end in it.
        callers[id] = continuation
        tickets[ticket] = id
        pump()
      }
    } onCancel: {
      Task { await self.cancel(ticket: ticket) }
    }
  }

  private func cancel(ticket: Int) {
    if let call = tickets[ticket] { withCore { $0.cancelCall(call, now: $1) } }
  }

  /// Makes a call for the app. Only one that reads is ever repeated.
  func callDirect(
    _ method: InlineProtocol.Method,
    _ input: RpcCall.OneOf_Input?,
    timeout: Duration?
  ) async throws -> RpcResult.OneOf_Result? {
    guard !hasEnded, core.status.link == .online || core.status.link == .connecting else {
      throw RealtimeDirectRpcError.notConnected
    }
    let request = RpcCall.with {
      $0.method = method
      $0.input = input
    }
    let reads = method.isReadOnly
    let options = CallOptions(kind: .direct, replay: reads ? .read : .once, timeout: timeout?.milliseconds)
    let outcome = await call(request, options)
    // An answer already includes the updates the server sent before it. They go
    // into the database first, or they would undo what the caller stores.
    if case .answered = outcome, !InlineProtocolTransferMethods.methods.contains(method) { await writes.drain() }
    switch outcome {
    case let .answered(.result(result)):
      return result.result
    case let .answered(.error(error)):
      throw RealtimeDirectRpcError.rpcError(
        errorCode: error.errorCode, message: error.message, code: Int(error.code)
      )
    case .unknown:
      throw RealtimeDirectRpcError.commitOutcomeUnknown
    case let .expired(sent):
      if sent, !reads { throw RealtimeDirectRpcError.commitOutcomeUnknown }
      // Without a connection it waited for one, and the server is not slow.
      throw core.status.link == .online ? RealtimeDirectRpcError.timeout : .notConnected
    case .full, .refused, .unsent: // Only queued work ends as unsent.
      throw RealtimeDirectRpcError.capacityExceeded
    case let .cancelled(sent):
      if sent, !reads { throw RealtimeDirectRpcError.commitOutcomeUnknown }
      guard hasEnded, !Task.isCancelled else { throw CancellationError() }
      throw RealtimeDirectRpcError.notConnected
    }
  }

  /// A call of the session's own, for a result of one kind.
  func fetch(_ method: InlineProtocol.Method, _ input: RpcCall.OneOf_Input) async throws -> RpcResult.OneOf_Result {
    let request = RpcCall.with {
      $0.method = method
      $0.input = input
    }
    switch await call(request, CallOptions(kind: .sync, replay: .read, timeout: 20000)) {
    case let .answered(.result(result)):
      guard let value = result.result else { throw TransactionError.invalid }
      return value
    case let .answered(.error(error)):
      throw TransactionError.rpcError(error)
    default:
      throw TransactionError.timeout
    }
  }

  /// Waits until updates are durable.
  func wait(_ start: (inout ClientCore, Millis) -> WaitID) async -> WaitEnd {
    guard !hasEnded else { return .lost }
    return await withCheckedContinuation { continuation in
      waiters[start(&core, now)] = continuation
      pump()
    }
  }

  // MARK: - The connection

  var isOnline: Bool { core.status.link == .online }

  /// Retries now if a retry is what it waits for.
  func connectNow() {
    if !isOnline { handle(.wake) }
  }

  func waitUntilOnline() async throws {
    while !isOnline {
      guard !hasEnded else { throw CancellationError() }
      try await Task.sleep(for: .milliseconds(50))
    }
  }

  // MARK: - Updates that came with a result

  func take(_ updates: [Update]) {
    withCore { _ = $0.apply(updates, now: $1) }
  }

  /// Returns once they are durable. Something the server is slow to fill in must
  /// not hold back the caller for long: sync goes on without it.
  func applyAndWait(_ updates: [Update]) async {
    _ = await wait { $0.apply(updates, timeout: 5000, now: $1) }
  }

  func catchUp(_ targets: [BucketKey: Int64]) {
    for (key, seq) in targets {
      guard let bucket = RealtimeCore.BucketKey(key) else { continue }
      withCore { _ = $0.reach(bucket, seq: seq, now: $1) }
    }
  }
}
