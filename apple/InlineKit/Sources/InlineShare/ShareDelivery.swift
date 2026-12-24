import Foundation
import InlineKit
import InlineProtocol
import Logger

extension ShareFileKind {
  var uploadKind: UploadKind {
    switch self {
    case .photo: .photo
    case .video: .video
    case .document: .document
    }
  }
}

/// How far a share is.
public struct ShareProgress: Sendable, Equatable {
  public enum Stage: Sendable, Equatable {
    /// Reading and converting this file.
    case preparing(ShareFileKind)
    case uploading
    case sending
  }

  public var stage: Stage
  /// Files fully uploaded, of all.
  public var uploadedFiles = 0
  public var totalFiles = 0
  /// Bytes of every file, once all of them are prepared and their sizes known.
  public var sentBytes: Int64?
  public var totalBytes: Int64?
  /// 0 to 1, for the whole share.
  public var fraction: Double
}

/// What the picker shows of a file once it is read.
struct ShareFilePreview: Sendable {
  let fileID: UUID
  let result: Result<PreparedShareFile, any Error>
}

/// Delivers one share. Files are read, prepared and uploaded as soon as it starts, while the
/// person still picks a chat; every upload stops short of finishing until Send, so the server
/// deletes all of it if they cancel. `send` then finishes the uploads and sends the messages:
/// nothing goes to any chat until every file is up.
actor ShareDelivery {
  struct Destination: Sendable, Hashable {
    let chatID: Int64
    let peer: InputPeer
  }

  private struct Item {
    let file: ShareFile
    var prepared: PreparedShareFile?
    var media: ShareMessages.Media?
    var failure: (any Error)?
    /// Uploaded part, 0 to 1.
    var uploaded = 0.0
    var sentBytes: Int64 = 0
    var totalBytes: Int64 = 0
    var isRunning = false
    /// Too large, or the person chose to send without it.
    var isLeftOut = false
  }

  /// One file that couldn't be delivered.
  private struct FileFailure: Error {
    let fileID: UUID
    let underlying: any Error
  }

  private let transport: any ShareTransport
  private let preparer: any ShareFilePreparing
  /// Off: uploads start at Send, for people who turned off uploading while writing.
  private let uploadsBeforeSend: Bool
  private let onPreview: @Sendable (ShareFilePreview) -> Void
  private let onProgress: @Sendable (ShareProgress) -> Void
  private let log = Log.scoped("ShareDelivery")

  /// Opens at Send. Uploads wait for it before they finish.
  private let finishGate = NativeUploadFinishGate()
  private var items: [Item]
  private var work: Task<Void, Never>?
  private var isPreparing = false
  private var preparingWaiters: [CheckedContinuation<Void, Never>] = []
  private var chats: [Int64: ShareMessages] = [:]
  private var isSending = false
  private var isCanceled = false
  /// `send` waiting for the files.
  private var filesWaiter: CheckedContinuation<Void, any Error>?
  /// What each chat that has everything was sent with.
  private var deliveredTexts: [Int64: String] = [:]

  /// The server takes 20 unfinished uploads and 2 GB of them per sign-in, counting thumbnails and
  /// the app's own. The rest of a big share goes up as earlier files finish, after Send.
  private struct UploadCost {
    var count: Int
    var bytes: Int64
  }

  static let maximumUploads = 12
  private static let maximumUploadBytes: Int64 = 1_000_000_000
  private var activeUploads = UploadCost(count: 0, bytes: 0)
  private var uploadWaiters: [(cost: UploadCost, continuation: CheckedContinuation<Void, any Error>)] = []

  init(
    files: [ShareFile],
    transport: any ShareTransport,
    preparer: any ShareFilePreparing,
    uploadsBeforeSend: Bool,
    onPreview: @escaping @Sendable (ShareFilePreview) -> Void = { _ in },
    onProgress: @escaping @Sendable (ShareProgress) -> Void = { _ in }
  ) {
    items = files.map { Item(file: $0) }
    self.transport = transport
    self.preparer = preparer
    self.uploadsBeforeSend = uploadsBeforeSend
    self.onPreview = onPreview
    self.onProgress = onProgress
  }

  /// Connects and starts on the files.
  func start() {
    guard !isCanceled, work == nil else { return }
    let transport = transport
    Task(priority: .userInitiated) { await transport.connect() }
    startFiles()
  }

  /// Sends to every destination, without the files in `leavingOut`, or throws a
  /// `ShareDeliveryError` that says who has it. Calling it again sends only what is missing.
  func send(text: String?, to destinations: [Destination], leavingOut: Set<UUID> = []) async throws {
    guard !isCanceled else { throw CancellationError() }
    for index in items.indices { items[index].isLeftOut = leavingOut.contains(items[index].file.id) }
    isSending = true
    defer { isSending = false }
    finishGate.open()
    start()
    reportProgress()
    do {
      try await waitForFiles()
    } catch let failure as FileFailure {
      throw ShareDeliveryError(
        underlying: failure.underlying, fileID: failure.fileID, undelivered: Set(destinations.map(\.chatID))
      )
    }
    reportProgress()

    let media = sentItems.compactMap(\.media)
    for destination in destinations {
      // A chat that has everything and is chosen again with another caption gets it again.
      let isNew = deliveredTexts[destination.chatID].map { $0 != text ?? "" } ?? (chats[destination.chatID] == nil)
      guard isNew else { continue }
      deliveredTexts[destination.chatID] = nil
      chats[destination.chatID] = ShareMessages(peer: destination.peer, fileCount: items.count)
    }
    // Each chat gets its messages in order; the chats don't wait for each other.
    let failures = await withTaskGroup(of: (Int64, (any Error)?).self) { group in
      for destination in destinations {
        group.addTask { [self] in
          do {
            try await deliver(text: text, media: media, to: destination.chatID)
            return (destination.chatID, nil)
          } catch {
            return (destination.chatID, error)
          }
        }
      }
      var failures: [Int64: any Error] = [:]
      for await (chatID, error) in group { failures[chatID] = error }
      return failures
    }
    try Task.checkCancellation()
    guard let first = destinations.first(where: { failures[$0.chatID] != nil }), let error = failures[first.chatID] else { return }
    throw ShareDeliveryError(
      underlying: error,
      delivered: Set(destinations.map(\.chatID)).subtracting(failures.keys),
      undelivered: Set(failures.keys)
    )
  }

  /// Ends the share: after it was sent, or to drop it. Stops what still runs and has the server
  /// drop the files it has only part of. One that can't be dropped now is recorded, and the app
  /// drops it later.
  func end() async {
    guard !isCanceled else { return }
    isCanceled = true
    filesWaiter?.resume(throwing: CancellationError())
    filesWaiter = nil
    for waiter in uploadWaiters { waiter.continuation.resume(throwing: CancellationError()) }
    uploadWaiters = []
    work?.cancel()
    await work?.value
    // An upload that failed stays on the server for another attempt, which won't come now.
    let unfinished = items.filter { $0.media == nil }.map { Self.uploadID(for: $0.file) }
    await withDiscardingTaskGroup { [transport] group in
      for id in unfinished.flatMap({ [$0, Self.thumbnailID(for: $0)] }) {
        group.addTask { await transport.discard(logicalID: id) }
      }
    }
    await transport.close()
  }

  // MARK: Files

  private var sentItems: [Item] { items.filter { !$0.isLeftOut } }

  /// Works through the files that still need it. They are prepared one at a time, which keeps an
  /// extension within its memory, and uploaded alongside.
  private func startFiles() {
    let pending = items.indices.filter { items[$0].media == nil && !items[$0].isRunning && !items[$0].isLeftOut }
    guard !pending.isEmpty else { return }
    for index in pending {
      items[index].failure = nil
      items[index].isRunning = true
    }
    let earlier = work
    work = Task(priority: .userInitiated) { [self] in
      await withTaskCancellationHandler {
        await withDiscardingTaskGroup { group in
          for index in pending {
            guard let file = await prepare(index) else { continue }
            group.addTask { await self.upload(file, index: index) }
          }
        }
        await earlier?.value
      } onCancel: {
        earlier?.cancel()
      }
    }
  }

  private func prepare(_ index: Int) async -> PreparedShareFile? {
    if let prepared = items[index].prepared { return prepared }
    await beginPreparing()
    defer { endPreparing() }
    do {
      try Task.checkCancellation()
      let prepared = try await preparer.prepare(items[index].file)
      items[index].prepared = prepared
      items[index].totalBytes = prepared.byteCount
      onPreview(.init(fileID: items[index].file.id, result: .success(prepared)))
      reportProgress()
      return prepared
    } catch {
      if !Task.isCancelled { onPreview(.init(fileID: items[index].file.id, result: .failure(error))) }
      settle(index, .failure(error))
      return nil
    }
  }

  /// Waits until no other file is being prepared. Send and Try Again start on the files that failed
  /// while an earlier round may still be busy with the others.
  private func beginPreparing() async {
    if isPreparing {
      await withCheckedContinuation { preparingWaiters.append($0) }
    } else {
      isPreparing = true
    }
  }

  private func endPreparing() {
    if preparingWaiters.isEmpty { isPreparing = false } else { preparingWaiters.removeFirst().resume() }
  }

  private static func uploadID(for file: ShareFile) -> String { "share:\(file.id.uuidString)" }
  private static func thumbnailID(for uploadID: String) -> String { "\(uploadID):thumbnail" }

  /// Waits for room for one more upload, first come first served.
  private func beginUpload(_ cost: UploadCost) async throws {
    guard !isCanceled else { throw CancellationError() }
    if uploadWaiters.isEmpty, hasRoom(for: cost) {
      take(cost)
    } else {
      try await withCheckedThrowingContinuation { uploadWaiters.append((cost, $0)) }
    }
  }

  private func endUpload(_ cost: UploadCost) {
    activeUploads.count -= cost.count
    activeUploads.bytes -= cost.bytes
    while let next = uploadWaiters.first, hasRoom(for: next.cost) {
      uploadWaiters.removeFirst()
      take(next.cost)
      next.continuation.resume()
    }
  }

  private func hasRoom(for cost: UploadCost) -> Bool {
    activeUploads.count == 0 || (activeUploads.count + cost.count <= Self.maximumUploads
      && activeUploads.bytes + cost.bytes <= Self.maximumUploadBytes)
  }

  private func take(_ cost: UploadCost) {
    activeUploads.count += cost.count
    activeUploads.bytes += cost.bytes
  }

  private func upload(_ file: PreparedShareFile, index: Int) async {
    let id = Self.uploadID(for: items[index].file)
    let gate = finishGate
    // A thumbnail is a photo of its own. Where the server can't take its name at the end, it would
    // have to be finished before Send, so such a file waits for Send instead.
    let namesThumbnailAtFinish = file.thumbnail != nil && transport.acceptsThumbnailAtFinish
    var thumbnail: Task<String?, any Error>?
    do {
      if !uploadsBeforeSend || (file.thumbnail != nil && !namesThumbnailAtFinish) { try await gate.wait() }
      let cost = UploadCost(count: file.thumbnail == nil ? 1 : 2, bytes: file.byteCount)
      try await beginUpload(cost)
      defer { endUpload(cost) }
      if let data = file.thumbnail {
        thumbnail = Task { [self] in try await uploadThumbnail(data, of: file, id: id, gate: gate) }
      }
      let running = thumbnail
      var thumbnailID: String?
      if let running, !namesThumbnailAtFinish {
        // A video without its thumbnail is better than no video.
        thumbnailID = await withTaskCancellationHandler { try? await running.value } onCancel: { running.cancel() }
      }
      let thumbnailAtFinish: (@Sendable () async throws -> String?)? = if let running, namesThumbnailAtFinish {
        { try await running.value }
      } else {
        nil
      }
      try Task.checkCancellation()
      let request = NativeMediaUploadRequest(
        logicalID: id,
        fileURL: file.url,
        fileName: file.name,
        mimeType: file.mimeType,
        kind: file.kind.uploadKind,
        thumbnailFileUniqueID: thumbnailID,
        metadata: file.video.map(Self.metadata),
        // An open gate holds nothing, and without one a small file goes up in a single request.
        finishGate: gate.isOpen ? nil : gate,
        thumbnailAtFinish: thumbnailAtFinish
      )
      let complete = try await transport.upload(request) { [weak self] sent, total in
        Task { await self?.uploaded(sent, of: total, index: index) }
      }
      try settle(index, .success(.init(input: Self.media(of: complete), isDocument: file.kind == .document)))
    } catch {
      // Wait for the thumbnail to be dropped too, while there is still a connection to do it on.
      thumbnail?.cancel()
      _ = await thumbnail?.result
      settle(index, .failure(error))
    }
  }

  private nonisolated func uploadThumbnail(
    _ data: Data, of file: PreparedShareFile, id: String, gate: NativeUploadFinishGate
  ) async throws -> String? {
    // Next to the file, in the share's folder.
    let url = file.url.deletingLastPathComponent().appendingPathComponent("thumbnail-\(UUID().uuidString)")
    try data.write(to: url, options: .atomic)
    defer { try? FileManager.default.removeItem(at: url) }
    let mimeType = MediaSendPreparation.preparedFormat(at: url)?.toMimeType() ?? "image/jpeg"
    let complete = try await transport.upload(
      NativeMediaUploadRequest(
        logicalID: Self.thumbnailID(for: id), fileURL: url, fileName: "thumbnail.jpg", mimeType: mimeType, kind: .photo,
        finishGate: gate.isOpen ? nil : gate
      ),
      progress: { _, _ in }
    )
    return complete.fileUniqueID
  }

  private func uploaded(_ sent: Int64, of total: Int64, index: Int) {
    guard total > 0, items[index].media == nil else { return }
    items[index].uploaded = max(items[index].uploaded, min(1, Double(sent) / Double(total)))
    items[index].sentBytes = max(items[index].sentBytes, min(sent, items[index].totalBytes))
    reportProgress()
  }

  private func settle(_ index: Int, _ result: Result<ShareMessages.Media, any Error>) {
    items[index].isRunning = false
    switch result {
    case let .success(media):
      items[index].media = media
      items[index].uploaded = 1
      items[index].sentBytes = items[index].totalBytes
    case let .failure(error):
      items[index].failure = error
      if !isCanceled { log.warning("A shared file failed: \(error)") }
    }
    reportProgress()
    guard let filesWaiter else { return }
    let items = sentItems
    if let failed = items.first(where: { $0.failure != nil }), let failure = failed.failure {
      self.filesWaiter = nil
      filesWaiter.resume(throwing: FileFailure(fileID: failed.file.id, underlying: failure))
    } else if items.allSatisfy({ $0.media != nil }) {
      self.filesWaiter = nil
      filesWaiter.resume()
    }
  }

  /// Files that failed before Send get another go first: the network may have been away.
  private func waitForFiles() async throws {
    guard sentItems.contains(where: { $0.media == nil }) else { return }
    startFiles()
    try await withCheckedThrowingContinuation { filesWaiter = $0 }
  }

  // MARK: Messages

  private func deliver(text: String?, media: [ShareMessages.Media], to chatID: Int64) async throws {
    guard let messages = chats[chatID]?.messages(text: text, media: media) else { return }
    while let sent = chats[chatID]?.sentCount, sent < messages.count {
      try Task.checkCancellation()
      guard !isCanceled else { throw CancellationError() }
      switch messages[sent] {
      case let .single(message): try await transport.send(message)
      case let .album(album): try await transport.send(album)
      }
      chats[chatID]?.markSent()
    }
    deliveredTexts[chatID] = text ?? ""
  }

  private func reportProgress() {
    guard isSending else { return }
    let items = sentItems
    let uploadedFiles = items.count { $0.media != nil }
    let isPrepared = items.allSatisfy { $0.prepared != nil }
    let (sentBytes, totalBytes) = items.reduce((0, 0)) { ($0.0 + $1.sentBytes, $0.1 + $1.totalBytes) }
    // Every byte is up, usually since before Send: only finishing and the messages are left.
    let stage: ShareProgress.Stage = if uploadedFiles == items.count || (isPrepared && sentBytes == totalBytes) {
      .sending
    } else if let index = items.firstIndex(where: { $0.prepared == nil }), items[..<index].allSatisfy({ $0.media != nil }) {
      .preparing(items[index].file.kind)
    } else {
      .uploading
    }
    // Reading and converting is a tenth of a file's share, uploading the rest; the messages
    // themselves are the last few percent.
    let files = items.reduce(0) { $0 + ($1.prepared == nil ? 0 : 0.1) + $1.uploaded * 0.9 }
    onProgress(ShareProgress(
      stage: stage,
      uploadedFiles: uploadedFiles,
      totalFiles: items.count,
      sentBytes: isPrepared && !items.isEmpty ? sentBytes : nil,
      totalBytes: isPrepared && !items.isEmpty ? totalBytes : nil,
      fraction: items.isEmpty ? 0.5 : 0.95 * files / Double(items.count)
    ))
  }

  private static func metadata(for video: PreparedShareFile.Video) -> CreateUploadInput.OneOf_Metadata {
    .video(.with {
      $0.width = UInt32(video.width)
      $0.height = UInt32(video.height)
      $0.duration = UInt32(video.duration)
      $0.isAnimated = video.isAnimated
      if let hasAudio = video.hasAudio { $0.hasAudio_p = hasAudio }
    })
  }

  private static func media(of complete: UploadComplete) throws -> InputMedia {
    switch complete.media {
    case let .photo(photo): .fromPhotoId(photo.id)
    case let .video(video): .fromVideoId(video.id)
    case let .document(document): .fromDocumentId(document.id)
    case .voice, nil: throw NativeMediaUploadError.unexpectedResponse
    }
  }
}
