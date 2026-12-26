import Auth
import Foundation
import InlineProtocol
import RealtimeCore

/// A short-lived connection for a process that only makes calls, such as the share extension.
///
/// It saves nothing and does not sync: updates that arrive are left for the app, which fetches them
/// like any it missed. `finish()` is final; make a new one for the next request.
public final actor RealtimeDirectSession {
  private let transport: any Transport
  private let auth: AuthHandle
  private let connectionAdmissionTimeout: Duration
  private var session: AccountSession?
  private var account: AuthAccountMutationToken?
  private var events: Task<Void, Never>?
  private var finished = false

  public init(
    transport: any Transport,
    auth: AuthHandle,
    connectionAdmissionTimeout: Duration = .seconds(10)
  ) {
    self.transport = transport
    self.auth = auth
    self.connectionAdmissionTimeout = connectionAdmissionTimeout
  }

  /// Connects ahead of the first call, or sooner than the next retry is due.
  public func connectIfNeeded() async {
    guard let account = try? auth.beginAccountMutation() else { return }
    await connect(account)?.connectNow()
  }

  public func callRpcDirect(
    method: InlineProtocol.Method,
    input: RpcCall.OneOf_Input?,
    timeout: Duration? = .seconds(15)
  ) async throws -> RpcResult.OneOf_Result? {
    guard !finished else { throw RealtimeDirectRpcError.notConnected }
    guard let account = try? auth.beginAccountMutation(), let session = await connect(account) else {
      throw finished ? RealtimeDirectRpcError.notConnected : .notAuthorized
    }
    // The call's own time starts once it can be sent.
    let opening = Task { try await session.waitUntilOnline() }
    let deadline = Task { [connectionAdmissionTimeout] in
      try await Task.sleep(for: connectionAdmissionTimeout)
      opening.cancel()
    }
    defer { deadline.cancel() }
    do {
      try await withTaskCancellationHandler { try await opening.value } onCancel: { opening.cancel() }
    } catch {
      try Task.checkCancellation()
      throw RealtimeDirectRpcError.notConnected
    }
    guard (try? auth.validateAccountMutation(account)) != nil else { throw RealtimeDirectRpcError.notAuthorized }
    return try await session.callDirect(method, input, timeout: timeout)
  }

  /// Ends the connection. Returns once nothing of it runs any more.
  public func finish() async {
    guard !finished else { return }
    finished = true
    await session?.end(.terminating)
    events?.cancel()
  }

  /// The session of this account. One value serves one account.
  private func connect(_ account: AuthAccountMutationToken) async -> AccountSession? {
    guard !finished else { return nil }
    if let session { return session.owner.accountID == account.userID ? session : nil }
    var config = CoreConfig()
    config.sync.isEnabled = false
    let session = AccountSession(
      owner: TransactionOwner(accountID: account.userID, generation: 1),
      config: config,
      facts: [.signedIn(true)],
      dependencies: .init(
        transport: transport,
        auth: auth,
        applyUpdates: NoStore(),
        syncStorage: NoStore(),
        persistence: nil,
        blockerResolver: nil,
        statusChanged: { _ in },
        received: { _ in }
      )
    )
    self.session = session
    events = Task { [events = transport.events] in
      for await event in events { await session.receive(event) }
    }
    await session.start()
    return session
  }
}

/// A session that does not sync asks for nothing to be stored.
private struct NoStore: ApplyUpdates, SyncStorage {
  func apply(updates _: [Update], source _: UpdateApplySource, sidecars _: UpdateSidecars?) async -> UpdateApplyResult {
    UpdateApplyResult(appliedCount: 0, failedCount: 1)
  }

  func getState() async throws -> SyncState { SyncState(lastSyncDate: 0) }
  func setState(_: SyncState) async -> Bool { false }
  func getBucketState(for _: BucketKey) async throws -> BucketState { BucketState(date: 0, seq: 0) }
  func setBucketState(for _: BucketKey, state _: BucketState) async -> Bool { false }
  func clearSyncState() async -> Bool { false }
}
