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

  /// How long one send may take before it counts as lost.
  private static let sendTimeout: Duration = .seconds(12)

  init(auth: AuthHandle = Auth.shared.handle) {
    session = RealtimeDirectSession(
      transport: NegotiatingRealtimeTransport(
        auth: auth,
        rsaPublicKeys: InlineProtocolTrustRoots.production,
        transportPreference: .stored(in: .shared)
      ),
      auth: auth,
      connectionAdmissionTimeout: .seconds(15)
    )
    uploads = DurableUploadCoordinator(transport: session, remembersServerTraits: true)
  }

  func connect() async { await session.connectIfNeeded() }

  var acceptsThumbnailAtFinish: Bool { uploads.acceptsThumbnailAtFinish }

  func upload(
    _ request: NativeMediaUploadRequest,
    progress: @escaping @Sendable (Int64, Int64) -> Void
  ) async throws -> UploadComplete {
    try await uploads.upload(request, progress: progress)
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
