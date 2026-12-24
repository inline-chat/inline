import Auth
import Foundation
import InlineProtocol
import Logger
import RealtimeV2

struct GridMembershipOperation: Equatable, Sendable {
  enum Kind: Equatable, Sendable {
    case create
    case join(roomID: Int64)
    case leave(roomID: Int64)
    case move(callID: String, roomID: Int64)

    /// Create, join or move: a change that puts this device's call in a room.
    var isClaim: Bool {
      if case .leave = self { false } else { true }
    }
  }

  let kind: Kind
  let spaceID: Int64
  let expectedMembershipID: String
  let intentRevision: Int
  let accountToken: AuthAccountMutationToken
  let microphoneEnabled: Bool
  let automaticMicrophoneChange: GridAutomaticMicrophoneChange?
  let accessRevision: Int
  let revision: Int
  let startedAt: Date
  /// Started by the app rather than a tap (a cold-start resume). Such a change
  /// is never repeated on its own: the user's own Resume decides.
  var isAutomatic = false
}

enum GridMembershipSyncEvent: Sendable {
  case created(GridMembershipOperation, GridRoomMutationResult)
  case joined(GridMembershipOperation, GridRoomMutationResult)
  case left(GridMembershipOperation, GridRoomMutationResult)
  case moved(GridMembershipOperation, GridRoomMutationResult)
  case failed(GridMembershipOperation, GridMembershipFailure)
}

enum GridMembershipFailure: Equatable, Sendable {
  /// The server refused the change, or it never left this device: nothing
  /// was committed.
  case rejected(String)
  /// No answer: the server may or may not have made the change. Only a fresh
  /// read can tell, so the room service reads before doing anything else.
  case unknown(String)

  var message: String {
    switch self {
      case let .rejected(message), let .unknown(message): message
    }
  }
}

/// The sole remote executor for Grid avatar membership changes.
///
/// The UI applies product state optimistically, then submits operations here.
/// A single retained worker preserves create/join/leave order at the server even
/// during rapid interaction. Events carry revisions so the room service can
/// ignore responses superseded by newer local intent without losing wire order.
@MainActor
final class GridMembershipSync {
  private struct QueuedOperation {
    let generation: Int
    let operation: GridMembershipOperation
  }

  private let api: GridRoomAPI
  private let auth: AuthHandle
  /// How long a change may wait for its answer. A change that waits longer is
  /// cancelled: if it never left the device it is dropped, and if it reached
  /// the server the room service reads the outcome back. Nothing queued behind
  /// it, Leave included, waits on a lost answer.
  private let replyDeadline: Duration
  private let log = Log.scoped("GridMembershipSync")
  private var generation = 0
  private var queue: [QueuedOperation] = []
  private var workerTask: Task<Void, Never>?
  private var workerGeneration: Int?
  private var subscribers: [UUID: AsyncStream<GridMembershipSyncEvent>.Continuation] = [:]

  init(api: GridRoomAPI, auth: AuthHandle, replyDeadline: Duration = .seconds(10)) {
    self.api = api
    self.auth = auth
    self.replyDeadline = replyDeadline
  }

  deinit {
    workerTask?.cancel()
    subscribers.values.forEach { $0.finish() }
  }

  func subscribe() -> AsyncStream<GridMembershipSyncEvent> {
    let id = UUID()
    let stream = AsyncStream.makeStream(
      of: GridMembershipSyncEvent.self,
      // Results are revisioned and every success carries authoritative Grid
      // state. A newer result supersedes an older event for a stalled consumer.
      bufferingPolicy: .bufferingNewest(64)
    )
    stream.continuation.onTermination = { [weak self] _ in
      Task { @MainActor in self?.subscribers.removeValue(forKey: id) }
    }
    subscribers[id] = stream.continuation
    return stream.stream
  }

  func submit(_ operation: GridMembershipOperation) {
    queue.append(QueuedOperation(generation: generation, operation: operation))
    startIfNeeded()
  }

  /// Invalidates queued work during logout. An in-flight RPC may still finish
  /// at the transport, but its event is discarded and it cannot retain the
  /// worker slot needed by a later authenticated generation.
  func reset() {
    generation &+= 1
    queue.removeAll()
    workerTask?.cancel()
    workerTask = nil
    workerGeneration = nil
  }

  private func startIfNeeded() {
    guard workerTask == nil, !queue.isEmpty else { return }
    let workerGeneration = generation
    self.workerGeneration = workerGeneration
    workerTask = Task { [weak self] in
      await self?.run(workerGeneration: workerGeneration)
    }
  }

  private func run(workerGeneration: Int) async {
    while !Task.isCancelled, generation == workerGeneration, !queue.isEmpty {
      let queued = queue.removeFirst()
      guard queued.generation == workerGeneration else { continue }
      let operation = queued.operation
      do {
        try auth.validateAccountMutation(operation.accountToken)
      } catch {
        guard !Task.isCancelled, workerGeneration == generation else { continue }
        broadcast(.failed(operation, .rejected(String(describing: error))))
        continue
      }
      do {
        let event = try await performWithinDeadline(operation)
        guard !Task.isCancelled, workerGeneration == generation else { continue }
        broadcast(event)
      } catch {
        guard !Task.isCancelled, workerGeneration == generation else { continue }
        let failure = Self.failure(for: error)
        log.error(
          "GRID_TRACE phase=membership_rpc_failed revision=\(operation.revision) outcome=\(failure.isUnknown ? "unknown" : "rejected")",
          error: error
        )
        broadcast(.failed(operation, failure))
      }
    }
    guard self.workerGeneration == workerGeneration else { return }
    workerTask = nil
    self.workerGeneration = nil
    startIfNeeded()
  }

  private func broadcast(_ event: GridMembershipSyncEvent) {
    subscribers.values.forEach { $0.yield(event) }
  }

  private func performWithinDeadline(_ operation: GridMembershipOperation) async throws -> GridMembershipSyncEvent {
    try await gridWithinDeadline(replyDeadline) { [weak self] in
      guard let self else { throw CancellationError() }
      return try await self.perform(operation)
    }
  }

  private func perform(_ operation: GridMembershipOperation) async throws -> GridMembershipSyncEvent {
    switch operation.kind {
      case .create:
        try await .created(
          operation,
          api.createRoom(
            spaceID: operation.spaceID,
            microphoneEnabled: operation.microphoneEnabled,
            expectedMembershipID: operation.expectedMembershipID,
            accountToken: operation.accountToken
          )
        )
      case let .join(roomID):
        try await .joined(
          operation,
          api.joinRoom(
            roomID: roomID,
            microphoneEnabled: operation.microphoneEnabled,
            expectedMembershipID: operation.expectedMembershipID,
            accountToken: operation.accountToken
          )
        )
      case let .leave(roomID):
        try await .left(
          operation,
          api.leaveRoom(
            roomID: roomID,
            expectedMembershipID: operation.expectedMembershipID,
            accountToken: operation.accountToken
          )
        )
      case let .move(callID, _):
        try await .moved(
          operation,
          api.moveCallHere(
            callID: callID,
            expectedMembershipID: operation.expectedMembershipID,
            accountToken: operation.accountToken
          )
        )
    }
  }

  /// Only an explicit server refusal proves nothing was committed. A lost
  /// connection, a deadline or an unreadable answer leaves the outcome open.
  static func failure(for error: any Error) -> GridMembershipFailure {
    if case let .rpcError(rpcError) = error as? TransactionError {
      return .rejected(rpcError.message.isEmpty ? "Grid couldn't make that change" : rpcError.message)
    }
    return .unknown(String(describing: error))
  }
}

extension GridMembershipFailure {
  var isUnknown: Bool {
    if case .unknown = self { true } else { false }
  }
}

struct GridMembershipDeadlineExceeded: Error, CustomStringConvertible, PrivacySafeErrorCategoryProviding {
  var description: String { "No answer from Grid in time" }
  var privacySafeErrorCategory: String { "realtime_rpc:timeout" }
}

/// Races `work` against `deadline` without waiting on a transport that
/// ignores cancellation: whichever finishes first decides. Cancelling the
/// caller cancels the work and returns at once.
@MainActor
func gridWithinDeadline<T: Sendable>(
  _ deadline: Duration,
  _ work: @escaping @MainActor () async throws -> T
) async throws -> T {
  let race = GridDeadlineRace<T>()
  return try await withTaskCancellationHandler {
    try await withCheckedThrowingContinuation { continuation in
      race.continuation = continuation
      race.work = Task { @MainActor in
        do {
          try race.finish(.success(await work()))
        } catch {
          race.finish(.failure(error))
        }
      }
      race.timer = Task { @MainActor in
        try? await Task.sleep(for: deadline)
        guard !Task.isCancelled else { return }
        race.finish(.failure(GridMembershipDeadlineExceeded()))
      }
    }
  } onCancel: {
    Task { @MainActor in race.finish(.failure(CancellationError())) }
  }
}

/// Settles exactly once; the loser is cancelled.
@MainActor
private final class GridDeadlineRace<T: Sendable> {
  var continuation: CheckedContinuation<T, any Error>?
  var work: Task<Void, Never>?
  var timer: Task<Void, Never>?

  func finish(_ result: Result<T, any Error>) {
    guard let continuation else { return }
    self.continuation = nil
    work?.cancel()
    timer?.cancel()
    continuation.resume(with: result)
  }
}
