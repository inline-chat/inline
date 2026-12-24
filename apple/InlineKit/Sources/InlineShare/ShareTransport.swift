import Auth
import Foundation
import InlineKit
import InlineProtocol
import RealtimeV2

/// The server as a share sees it.
protocol ShareTransport: Sendable {
  /// Opens the connection ahead of the first request. Cheap to repeat.
  func connect() async
  /// Whether a held upload can name its thumbnail when it finishes; learned from earlier uploads.
  var acceptsThumbnailAtFinish: Bool { get }
  func upload(
    _ request: NativeMediaUploadRequest,
    progress: @escaping @Sendable (Int64, Int64) -> Void
  ) async throws -> UploadComplete
  /// Drops what a failed upload left on the server.
  func discard(logicalID: String) async
  func send(_ message: SendMessageInput) async throws
  func send(_ album: SendMultiMediaInput) async throws
  func close() async
}

/// One connection for one share. The app's own connection, database and sync aren't available in
/// an extension, and a share needs none of them.
final class RealtimeShareTransport: ShareTransport {
  private let session: RealtimeDirectSession
  private let uploads: DurableUploadCoordinator
  /// Drops what a share that iOS ended left on the server. Uploads wait for it, to have the room.
  private let cleanup: Task<Void, Never>

  /// How long one send may take before it counts as lost.
  private static let sendTimeout: Duration = .seconds(12)

  init(workspace: ShareWorkspace, auth: AuthHandle = Auth.shared.handle) {
    let session = RealtimeDirectSession(
      transport: NegotiatingRealtimeTransport(
        auth: auth,
        rsaPublicKeys: InlineProtocolTrustRoots.production,
        transportPreference: .stored(in: .shared)
      ),
      auth: auth,
      connectionAdmissionTimeout: .seconds(15)
    )
    let noted = NotedUploadTransport(base: session, workspace: workspace)
    self.session = session
    uploads = DurableUploadCoordinator(
      transport: noted, staging: ShareUploadStaging(workspace: workspace), remembersServerTraits: true
    )
    cleanup = Task(priority: .userInitiated) {
      guard !workspace.abandonedUploads.isEmpty else { return }
      await session.connectIfNeeded()
      await noted.cancelAbandoned()
    }
  }

  func connect() async { await session.connectIfNeeded() }

  var acceptsThumbnailAtFinish: Bool { uploads.acceptsThumbnailAtFinish }

  func upload(
    _ request: NativeMediaUploadRequest,
    progress: @escaping @Sendable (Int64, Int64) -> Void
  ) async throws -> UploadComplete {
    await withTaskCancellationHandler { await cleanup.value } onCancel: { cleanup.cancel() }
    return try await uploads.upload(request, progress: progress)
  }

  func discard(logicalID: String) async { await uploads.discard(logicalID: logicalID) }

  func send(_ message: SendMessageInput) async throws {
    guard case .sendMessage? = try await call(.sendMessage, .sendMessage(message)) else { throw ShareError.unexpectedReply }
  }

  func send(_ album: SendMultiMediaInput) async throws {
    guard case .sendMultiMedia? = try await call(.sendMultiMedia, .sendMultiMedia(album)) else {
      throw ShareError.unexpectedReply
    }
  }

  func close() async { await session.finish() }

  /// Every message has a random ID the server stores once, so a send whose answer was lost is
  /// sent again rather than reported as uncertain.
  private func call(_ method: InlineProtocol.Method, _ input: RpcCall.OneOf_Input) async throws -> RpcResult.OneOf_Result? {
    do {
      return try await session.callRpcDirect(method: method, input: input, timeout: Self.sendTimeout)
    } catch RealtimeDirectRpcError.notConnected, RealtimeDirectRpcError.timeout, RealtimeDirectRpcError.commitOutcomeUnknown {
      try Task.checkCancellation()
      return try await session.callRpcDirect(method: method, input: input, timeout: Self.sendTimeout)
    }
  }
}

/// Keeps the copies uploads are read from in the share's workspace, so they go away with it, also
/// when iOS ended the share. What the server must still be told stays where the app finds it.
struct ShareUploadStaging: NativeUploadStaging {
  private let copies: FileNativeUploadStagingStore
  private let cancellations: FileNativeUploadStagingStore

  init(workspace: ShareWorkspace, cancellations: FileNativeUploadStagingStore = .shared) {
    copies = FileNativeUploadStagingStore(root: workspace.directory.appendingPathComponent("staged", isDirectory: true))
    self.cancellations = cancellations
  }

  func stage(logicalID: String, sourceURL: URL) async throws -> URL {
    try await copies.stage(logicalID: logicalID, sourceURL: sourceURL)
  }

  func sourceHash(
    logicalID: String,
    stagedURL: URL,
    compute: @escaping @Sendable (URL) async throws -> (Int64, Data)
  ) async throws -> (Int64, Data) {
    try await copies.sourceHash(logicalID: logicalID, stagedURL: stagedURL, compute: compute)
  }

  func discard(logicalID: String) async { await copies.discard(logicalID: logicalID) }

  func identitySalt(logicalID: String) async throws -> Data { try await copies.identitySalt(logicalID: logicalID) }

  func invalidateIdentity(logicalID: String) async { await copies.invalidateIdentity(logicalID: logicalID) }

  func pendingCancellationIDs(owner: String) async -> [Data] { await cancellations.pendingCancellationIDs(owner: owner) }

  func recordPendingCancellation(uploadID: Data, owner: String) async {
    await cancellations.recordPendingCancellation(uploadID: uploadID, owner: owner)
  }

  func removePendingCancellation(uploadID: Data, owner: String) async {
    await cancellations.removePendingCancellation(uploadID: uploadID, owner: owner)
  }
}

/// Notes each upload in the share's workspace for as long as the server counts it as unfinished.
struct NotedUploadTransport: NativeUploadRPCTransport {
  let base: any NativeUploadRPCTransport
  let workspace: ShareWorkspace

  func callUploadRPC(
    method: InlineProtocol.Method,
    input: RpcCall.OneOf_Input?,
    timeout: Duration?
  ) async throws -> RpcResult.OneOf_Result? {
    // Before the call: the server may create it even if its answer never arrives.
    if case let .createUpload(create)? = input { workspace.noteUpload(create.uploadID) }
    do {
      let result = try await base.callUploadRPC(method: method, input: input, timeout: timeout)
      note(input, result)
      return result
    } catch let error as RealtimeDirectRpcError {
      // The server doesn't know it, or not as this person's.
      if case let .cancelUpload(cancel)? = input, case let .rpcError(_, _, code) = error,
         [400, 401, 403, 404, 410].contains(code)
      {
        workspace.forgetUpload(cancel.uploadID)
      }
      throw error
    }
  }

  func prewarmUploadTransport() async { await base.prewarmUploadTransport() }

  private func note(_ input: RpcCall.OneOf_Input?, _ result: RpcResult.OneOf_Result?) {
    switch (input, result) {
    case let (.createUpload(create)?, .createUpload(created)?):
      if created.uploadID != create.uploadID {
        workspace.noteUpload(created.uploadID)
        workspace.forgetUpload(create.uploadID)
      }
      if created.hasComplete { workspace.forgetUpload(created.uploadID) }
    case let (.finishUpload(finish)?, .finishUpload(finished)?):
      if case .complete? = finished.state { workspace.forgetUpload(finish.uploadID) }
    case let (.getUploadState(get)?, .getUploadState(state)?):
      if state.hasComplete { workspace.forgetUpload(get.uploadID) }
    case let (.cancelUpload(cancel)?, .cancelUpload?):
      workspace.forgetUpload(cancel.uploadID)
    default: break
    }
  }

  func cancelAbandoned() async {
    await withDiscardingTaskGroup { group in
      for id in workspace.abandonedUploads {
        group.addTask {
          _ = try? await callUploadRPC(
            method: .cancelUpload, input: .cancelUpload(.with { $0.uploadID = id }), timeout: .seconds(5)
          )
        }
      }
    }
  }
}
