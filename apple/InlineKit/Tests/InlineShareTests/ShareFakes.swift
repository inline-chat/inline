import Foundation
import InlineKit
import InlineProtocol
import os
import RealtimeV2
@testable import InlineShare

/// Records what a share asks of the server, and fails or stalls where a test says so.
final class FakeTransport: ShareTransport {
  struct State {
    var connects = 0
    var closes = 0
    var started: [String] = []
    var heldAtFinish: Set<String> = []
    var finished: [String] = []
    var canceled: [String] = []
    var discarded: Set<String> = []
    var active = 0
    var mostActive = 0
    var thumbnails: [String: String] = [:]
    var messages: [SendMessageInput] = []
    var albums: [SendMultiMediaInput] = []
    var uploadFailures: [String: [any Error]] = [:]
    var sendFailures: [Int64: [any Error]] = [:]
    var mediaID: Int64 = 100
  }

  let state = OSAllocatedUnfairLock(uncheckedState: State())
  let acceptsThumbnailAtFinish: Bool

  init(acceptsThumbnailAtFinish: Bool = true) { self.acceptsThumbnailAtFinish = acceptsThumbnailAtFinish }

  var now: State { state.withLockUnchecked { $0 } }

  func connect() async { state.withLock { $0.connects += 1 } }
  func close() async { state.withLock { $0.closes += 1 } }

  func upload(
    _ request: NativeMediaUploadRequest,
    progress: @escaping @Sendable (Int64, Int64) -> Void
  ) async throws -> UploadComplete {
    let name = request.logicalID.hasSuffix(":thumbnail") ? "thumbnail" : request.fileName
    // As on the server: twenty unfinished uploads per sign-in.
    let hasRoom = state.withLock { state in
      guard state.active < 20 else { return false }
      state.started.append(name)
      state.active += 1
      state.mostActive = max(state.mostActive, state.active)
      return true
    }
    guard hasRoom else { throw RealtimeDirectRpcError.rpcError(errorCode: .rateLimit, message: nil, code: 429) }
    defer { state.withLock { $0.active -= 1 } }
    if let failure = state.withLockUnchecked({ state -> (any Error)? in
      guard state.uploadFailures[name]?.isEmpty == false else { return nil }
      return state.uploadFailures[name]?.removeFirst()
    }) { throw failure }
    progress(5, 10)
    do {
      if let gate = request.finishGate {
        state.withLock { _ = $0.heldAtFinish.insert(name) }
        try await gate.wait()
      }
      if let thumbnail = try await request.thumbnailAtFinish?() ?? request.thumbnailFileUniqueID {
        state.withLock { $0.thumbnails[name] = thumbnail }
      }
      try Task.checkCancellation()
    } catch {
      state.withLock { $0.canceled.append(name) }
      throw error
    }
    let id = state.withLock { state in
      state.finished.append(name)
      state.mediaID += 1
      return state.mediaID
    }
    return .with {
      $0.fileUniqueID = "file-\(name)"
      switch request.kind {
      case .video: $0.video = .with { $0.id = id }
      case .document: $0.document = .with { $0.id = id }
      default: $0.photo = .with { $0.id = id }
      }
    }
  }

  func discard(logicalID: String) async { state.withLock { _ = $0.discarded.insert(logicalID) } }

  func send(_ message: SendMessageInput) async throws {
    try fail(message.peerID)
    state.withLock { $0.messages.append(message) }
  }

  func send(_ album: SendMultiMediaInput) async throws {
    try fail(album.peerID)
    state.withLock { $0.albums.append(album) }
  }

  private func fail(_ peer: InputPeer) throws {
    let failure = state.withLockUnchecked { state -> (any Error)? in
      guard state.sendFailures[peer.chatNumber]?.isEmpty == false else { return nil }
      return state.sendFailures[peer.chatNumber]?.removeFirst()
    }
    if let failure { throw failure }
  }
}

extension InputPeer {
  var chatNumber: Int64 {
    switch type {
    case let .user(user): user.userID
    case let .chat(chat): chat.chatID
    default: 0
    }
  }
}

/// Prepares files by name: "clip.mov" is a video with a thumbnail, "paper.pdf" a document.
final class FakePreparer: ShareFilePreparing {
  let failures = OSAllocatedUnfairLock<[String: [any Error]]>(uncheckedState: [:])
  let running = OSAllocatedUnfairLock(initialState: (now: 0, most: 0))
  let started = OSAllocatedUnfairLock<[String]>(initialState: [])
  /// Files that take until they are removed from here.
  let slow = OSAllocatedUnfairLock<Set<String>>(initialState: [])

  func prepare(_ file: ShareFile) async throws -> PreparedShareFile {
    running.withLock { $0.now += 1; $0.most = max($0.most, $0.now) }
    defer { running.withLock { $0.now -= 1 } }
    started.withLock { $0.append(file.name) }
    repeat { try await Task.sleep(for: .milliseconds(2)) } while slow.withLock { $0.contains(file.name) }
    if let failure = failures.withLockUnchecked({ failures -> (any Error)? in
      guard failures[file.name]?.isEmpty == false else { return nil }
      return failures[file.name]?.removeFirst()
    }) { throw failure }
    return PreparedShareFile(
      url: FileManager.default.temporaryDirectory.appendingPathComponent("share-tests-none"),
      name: file.name,
      mimeType: "application/octet-stream",
      kind: file.kind,
      video: file.kind == .video ? .init(width: 1, height: 1, duration: 1, hasAudio: true) : nil,
      thumbnail: file.kind == .video ? Data([1]) : nil
    )
  }
}

extension ShareFile {
  static func fake(_ name: String, _ kind: ShareFileKind = .photo) -> ShareFile {
    ShareFile(source: .url(URL(fileURLWithPath: "/tmp/\(name)")), suggestedName: name, typeIdentifier: nil, kind: kind)
  }
}

extension ShareDelivery.Destination {
  static func thread(_ id: Int64) -> Self { .init(chatID: id, peer: Peer.thread(id: id).toInputPeer()) }
}

/// Waits for something another task is about to do.
func eventually(_ what: String = "", _ condition: @Sendable () async -> Bool) async throws {
  for _ in 0 ..< 1_000 {
    if await condition() { return }
    try await Task.sleep(for: .milliseconds(5))
  }
  struct NeverHappened: Error { let what: String }
  throw NeverHappened(what: what)
}
