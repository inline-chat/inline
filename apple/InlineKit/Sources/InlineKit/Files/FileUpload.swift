import Combine
import Foundation
import GRDB
import InlineProtocol
import Logger
import AVFoundation
import Auth

#if canImport(AppKit)
import AppKit
#endif

#if canImport(UIKit)
import UIKit
#endif

public struct UploadResult: Sendable {
  public var photoId: Int64?
  public var videoId: Int64?
  public var documentId: Int64?
  public var voiceId: Int64?
}

private struct UploadTaskInfo {
  let task: Task<UploadResult, any Error>
  let priority: TaskPriority
  let startTime: Date
  var progress: UploadProgressSnapshot
}

struct BoundedTerminalStateKeys: Sendable {
  private let limit: Int
  private(set) var keys: [String] = []

  init(limit: Int) {
    self.limit = max(0, limit)
  }

  mutating func record(_ key: String) -> [String] {
    keys.removeAll { $0 == key }
    keys.append(key)

    let overflow = max(0, keys.count - limit)
    guard overflow > 0 else { return [] }
    let evicted = Array(keys.prefix(overflow))
    keys.removeFirst(overflow)
    return evicted
  }

  mutating func remove(_ key: String) {
    keys.removeAll { $0 == key }
  }

  mutating func removeAll() {
    keys.removeAll(keepingCapacity: true)
  }
}

public enum UploadProgressStage: String, Sendable, Equatable {
  case processing
  case uploading
  case completed
  case failed
}

public struct UploadProgressSnapshot: Sendable, Equatable {
  public let id: String
  public let stage: UploadProgressStage
  public let bytesSent: Int64
  public let totalBytes: Int64
  public let fractionCompleted: Double
  public let errorDescription: String?

  private init(
    id: String,
    stage: UploadProgressStage,
    bytesSent: Int64,
    totalBytes: Int64,
    fractionCompleted: Double,
    errorDescription: String? = nil
  ) {
    self.id = id
    self.stage = stage
    self.bytesSent = max(0, bytesSent)
    self.totalBytes = max(0, totalBytes)
    self.fractionCompleted = min(max(fractionCompleted, 0), 1)
    self.errorDescription = errorDescription
  }

  public static func processing(id: String) -> UploadProgressSnapshot {
    UploadProgressSnapshot(
      id: id,
      stage: .processing,
      bytesSent: 0,
      totalBytes: 0,
      fractionCompleted: 0
    )
  }

  public static func uploading(id: String, bytesSent: Int64, totalBytes: Int64) -> UploadProgressSnapshot {
    let clampedTotal = max(0, totalBytes)
    let clampedBytes = min(max(0, bytesSent), clampedTotal)
    let fraction = clampedTotal > 0 ? Double(clampedBytes) / Double(clampedTotal) : 0
    return UploadProgressSnapshot(
      id: id,
      stage: .uploading,
      bytesSent: clampedBytes,
      totalBytes: clampedTotal,
      fractionCompleted: fraction
    )
  }

  public static func completed(id: String, totalBytes: Int64) -> UploadProgressSnapshot {
    let clampedTotal = max(0, totalBytes)
    return UploadProgressSnapshot(
      id: id,
      stage: .completed,
      bytesSent: clampedTotal,
      totalBytes: clampedTotal,
      fractionCompleted: 1
    )
  }

  public static func failed(id: String, error: Error?) -> UploadProgressSnapshot {
    UploadProgressSnapshot(
      id: id,
      stage: .failed,
      bytesSent: 0,
      totalBytes: 0,
      fractionCompleted: 0,
      errorDescription: error?.localizedDescription
    )
  }

  public var pendingRetryDescription: String? { stage == .failed ? String(localized: "Waiting to retry") : nil }
}

public enum UploadStatus {
  case notFound
  case inProgress(UploadProgressSnapshot)
  case completed
  case failed
}

public enum DocumentPendingUploadDisplayState: Equatable, Sendable {
  case failed
  case inactive
  case processing
  case uploading(bytesSent: Int64, totalBytes: Int64)

  public static func resolve(
    isPendingMessage: Bool,
    isFailedMessage: Bool = false,
    localDocumentId: Int64?,
    progress: UploadProgressSnapshot?
  ) -> DocumentPendingUploadDisplayState {
    if isFailedMessage { return .failed }
    guard isPendingMessage, localDocumentId != nil else {
      return .inactive
    }

    guard let progress else {
      return .processing
    }

    switch progress.stage {
    case .processing:
      return .processing
    case .uploading, .completed:
      let totalBytes = max(progress.totalBytes, progress.bytesSent)
      return .uploading(bytesSent: progress.bytesSent, totalBytes: totalBytes)
    case .failed:
      // A failed attempt does not make a pending outgoing attachment complete.
      // The transaction owner may retry it, and the user must retain a visible
      // pending/cancel state until that transaction itself becomes terminal.
      return .processing
    }
  }
}

public actor FileUploader {
  public static let shared = FileUploader()
  static let terminalStateRetentionLimit = 256
  static let inactivePublisherRetentionLimit = 256

  // Replace simple dictionaries with more structured storage
  private var uploadTasks: [String: UploadTaskInfo] = [:]
  private var finishedUploads: [String: UploadResult] = [:]
  private var progressHandlers: [String: @Sendable (UploadProgressSnapshot) -> Void] = [:]
  private var progressPublishers: [String: CurrentValueSubject<UploadProgressSnapshot, Never>] = [:]
  private var latestProgress: [String: UploadProgressSnapshot] = [:]
  private var cleanupTasks: [String: Task<Void, Never>] = [:]
  private var terminalStateKeys = BoundedTerminalStateKeys(limit: terminalStateRetentionLimit)
  private var inactivePublisherKeys = BoundedTerminalStateKeys(limit: inactivePublisherRetentionLimit)
  private var activeUploadTokens: [String: UUID] = [:]
  private var uploadResetTask: Task<Void, Never>?
  private var cancellationTasks: [String: Task<Void, Never>] = [:]
  private var uploadSessionGeneration: UInt64 = 0
  /// Uploads started at attach, holding their finish until their send arrives.
  private var earlyFinishGates: [String: NativeUploadFinishGate] = [:]

  private init() {}

  // MARK: - Task Management

  private func registerTask(
    uploadId: String,
    token: UUID,
    task: Task<UploadResult, any Error>,
    priority: TaskPriority = .userInitiated
  ) {
    let initialProgress = latestProgress[uploadId] ?? .processing(id: uploadId)
    uploadTasks[uploadId] = UploadTaskInfo(
      task: task,
      priority: priority,
      startTime: Date(),
      progress: initialProgress
    )
    publishProgress(uploadId: uploadId, progress: initialProgress)

    // Setup cleanup task
    cleanupTasks[uploadId] = Task { [weak self] in
      do {
        _ = try await task.value
        await self?.handleTaskCompletion(uploadId: uploadId, token: token)
      } catch {
        await self?.handleTaskFailure(uploadId: uploadId, token: token, error: error)
      }
    }
  }

  private func handleTaskCompletion(uploadId: String, token: UUID) {
    guard activeUploadTokens[uploadId] == token else { return }
    Log.shared.debug("[FileUploader] Upload task completed for \(uploadId)")
    if let latest = latestProgress[uploadId], latest.stage != .completed {
      let totalBytes = max(latest.totalBytes, latest.bytesSent)
      publishProgress(uploadId: uploadId, progress: .completed(id: uploadId, totalBytes: totalBytes))
    }
    uploadTasks.removeValue(forKey: uploadId)
    earlyFinishGates.removeValue(forKey: uploadId)
    cleanupTasks.removeValue(forKey: uploadId)
    progressHandlers.removeValue(forKey: uploadId)
    activeUploadTokens.removeValue(forKey: uploadId)
  }

  private func handleTaskFailure(uploadId: String, token: UUID, error: Error) {
    guard activeUploadTokens[uploadId] == token else { return }
    if Self.isCancellation(error) {
      releaseCancelledUploadState(uploadId: uploadId)
      return
    }

    // One attempt failing is not a failed send: the send retries or waits for the connection,
    // and reports a terminal failure itself.
    Log.shared.warning("[FileUploader] Upload attempt failed for \(uploadId): \(error.localizedDescription)")
    publishProgress(uploadId: uploadId, progress: .failed(id: uploadId, error: error))
    uploadTasks.removeValue(forKey: uploadId)
    earlyFinishGates.removeValue(forKey: uploadId)
    cleanupTasks.removeValue(forKey: uploadId)
    progressHandlers.removeValue(forKey: uploadId)
    activeUploadTokens.removeValue(forKey: uploadId)
  }

  // MARK: - Progress Tracking

  /// A send joining an upload already running must not reset its progress to processing.
  private func publishProcessingUnlessRunning(uploadId: String) {
    guard uploadTasks[uploadId] == nil else { return }
    publishProgress(uploadId: uploadId, progress: .processing(id: uploadId))
  }

  private func updateProgress(uploadId: String, token: UUID, progress: UploadProgressSnapshot) {
    guard uploadTasks[uploadId] != nil, activeUploadTokens[uploadId] == token else { return }
    publishProgress(uploadId: uploadId, progress: progress)
  }

  private func publishProgress(uploadId: String, progress: UploadProgressSnapshot) {
    inactivePublisherKeys.remove(uploadId)
    latestProgress[uploadId] = progress
    if var taskInfo = uploadTasks[uploadId] {
      taskInfo.progress = progress
      uploadTasks[uploadId] = taskInfo
    }

    if let handler = progressHandlers[uploadId] {
      Task { @MainActor in
        await MainActor.run {
          handler(progress)
        }
      }
    }

    if let publisher = progressPublishers[uploadId] {
      publisher.send(progress)
    }

    if progress.stage == .completed || progress.stage == .failed {
      if progress.stage == .completed {
        finishProgressPublisher(uploadId: uploadId)
      } else if progressPublishers[uploadId] != nil {
        // A failed attempt is not the end: the send retries under the same upload id, and views
        // that bound to this stream must see that attempt's progress. The message status says
        // when the send has really failed. Kept like any idle stream, so the set stays bounded.
        retainInactivePublisher(uploadId: uploadId)
      }
      let evicted = terminalStateKeys.record(uploadId)
      for evictedID in evicted {
        latestProgress.removeValue(forKey: evictedID)
        finishedUploads.removeValue(forKey: evictedID)
        finishProgressPublisher(uploadId: evictedID)
      }
    }
  }

  private func progressPublisher(for uploadId: String) -> AnyPublisher<UploadProgressSnapshot, Never> {
    if uploadResetTask != nil {
      return Just(.failed(id: uploadId, error: FileUploadError.uploadCancelled)).eraseToAnyPublisher()
    }

    if let latest = latestProgress[uploadId], latest.stage == .completed {
      return Just(latest).eraseToAnyPublisher()
    }

    let publisher: CurrentValueSubject<UploadProgressSnapshot, Never>
    if let existing = progressPublishers[uploadId] {
      publisher = existing
      if uploadTasks[uploadId] == nil {
        retainInactivePublisher(uploadId: uploadId)
      }
    } else {
      let initialProgress = latestProgress[uploadId] ?? .processing(id: uploadId)
      publisher = CurrentValueSubject<UploadProgressSnapshot, Never>(initialProgress)
      progressPublishers[uploadId] = publisher
      retainInactivePublisher(uploadId: uploadId)
    }

    return publisher.eraseToAnyPublisher()
  }

  private func retainInactivePublisher(uploadId: String) {
    let evicted = inactivePublisherKeys.record(uploadId)
    for evictedID in evicted {
      guard uploadTasks[evictedID] == nil else { continue }
      finishProgressPublisher(uploadId: evictedID)
    }
  }

  private func finishProgressPublisher(uploadId: String) {
    let publisher = progressPublishers.removeValue(forKey: uploadId)
    inactivePublisherKeys.remove(uploadId)
    publisher?.send(completion: .finished)
  }

  private func currentProgress(for uploadId: String) -> UploadProgressSnapshot? {
    latestProgress[uploadId] ?? uploadTasks[uploadId]?.progress ?? progressPublishers[uploadId]?.value
  }

  public func videoProgressPublisher(videoLocalId: Int64) -> AnyPublisher<UploadProgressSnapshot, Never> {
    progressPublisher(for: getUploadId(videoId: videoLocalId))
  }

  public func currentVideoProgress(videoLocalId: Int64) -> UploadProgressSnapshot? {
    currentProgress(for: getUploadId(videoId: videoLocalId))
  }

  public func documentProgressPublisher(documentLocalId: Int64) -> AnyPublisher<UploadProgressSnapshot, Never> {
    progressPublisher(for: getUploadId(documentId: documentLocalId))
  }

  public func currentDocumentProgress(documentLocalId: Int64) -> UploadProgressSnapshot? {
    currentProgress(for: getUploadId(documentId: documentLocalId))
  }

  public func photoProgressPublisher(photoLocalId: Int64) -> AnyPublisher<UploadProgressSnapshot, Never> {
    progressPublisher(for: getUploadId(photoId: photoLocalId))
  }

  public func voiceProgressPublisher(voiceLocalId: Int64) -> AnyPublisher<UploadProgressSnapshot, Never> {
    progressPublisher(for: getUploadId(voiceId: voiceLocalId))
  }

  public func setUploadProgressHandler(
    for uploadId: String,
    handler: @escaping @Sendable (UploadProgressSnapshot) -> Void
  ) {
    guard uploadResetTask == nil else { return }
    progressHandlers[uploadId] = handler

    let currentProgress = latestProgress[uploadId] ?? uploadTasks[uploadId]?.progress
    if let currentProgress {
      Task { @MainActor in
        await MainActor.run {
          handler(currentProgress)
        }
      }
    }
  }

  public func clearUploadProgressHandler(for uploadId: String) {
    progressHandlers.removeValue(forKey: uploadId)
  }

  // Legacy API preserved for existing call sites that only understand fraction and -1 processing sentinel.
  public func setProgressHandler(for uploadId: String, handler: @escaping @Sendable (Double) -> Void) {
    setUploadProgressHandler(for: uploadId) { progress in
      switch progress.stage {
      case .processing:
        handler(-1)
      case .uploading, .completed:
        handler(progress.fractionCompleted)
      case .failed:
        handler(0)
      }
    }
  }

  public func clearProgressHandler(for uploadId: String) {
    clearUploadProgressHandler(for: uploadId)
  }

  // MARK: - Upload Methods

  public func uploadPhoto(
    photoInfo: PhotoInfo
  ) async throws -> Int64 {
    guard uploadResetTask == nil else { throw FileUploadError.uploadCancelled }
    let source = try Self.photoSource(photoInfo)
    guard let localPhotoId = photoInfo.photo.id else { throw FileUploadError.invalidPhotoId }
    let uploadId = getUploadId(photoId: localPhotoId)

    publishProcessingUnlessRunning(uploadId: uploadId)

    try await startUpload(
      media: .photo(photoInfo),
      localUrl: source.url,
      mimeType: source.mimeType,
      fileName: source.fileName
    )

    return localPhotoId
  }

  private static func photoSource(_ photoInfo: PhotoInfo) throws -> (url: URL, mimeType: String, fileName: String) {
    guard let localPath = photoInfo.bestPhotoSize()?.localPath else { throw FileUploadError.invalidPhoto }
    let url = FileHelpers.getLocalCacheDirectory(for: .photos).appendingPathComponent(localPath)
    let format = photoInfo.photo.format
    let fileName = localPath.components(separatedBy: "/").last ?? "" + format.toExt()
    return (url, format.toMimeType(), fileName)
  }

  private static func documentSource(_ documentInfo: DocumentInfo) throws -> (url: URL, mimeType: String, fileName: String) {
    guard let localPath = documentInfo.document.localPath else {
      Log.shared.error("Document did not have a local path")
      throw FileUploadError.invalidDocument
    }
    let url = FileHelpers.getLocalCacheDirectory(for: .documents).appendingPathComponent(localPath)
    return (
      url,
      documentInfo.document.mimeType ?? "application/octet-stream",
      documentInfo.document.fileName ?? "document"
    )
  }

  public func uploadVideo(
    videoInfo: VideoInfo
  ) async throws -> Int64 {
    let video = try await videoUpload(videoInfo)
    try await startUpload(
      media: video.media,
      localUrl: video.source.url,
      mimeType: video.source.mimeType,
      fileName: video.source.fileName,
      videoMetadata: video.metadata
    )
    return video.localId
  }

  /// What `uploadVideo` uploads: the persisted video, its file, and checked metadata.
  private func videoUpload(_ videoInfo: VideoInfo) async throws -> (
    media: FileMediaItem,
    source: (url: URL, mimeType: String, fileName: String),
    metadata: ApiClient.VideoUploadMetadata,
    localId: Int64
  ) {
    guard uploadResetTask == nil else { throw FileUploadError.uploadCancelled }
    let startingSessionGeneration = uploadSessionGeneration

    // Ensure we have a persisted local video row and id
    var resolvedVideoInfo = videoInfo
    var video = resolvedVideoInfo.video
    let localVideoId = try resolveLocalVideoId(for: video)
    video.id = localVideoId
    resolvedVideoInfo.video = video

    guard let localPath = resolvedVideoInfo.video.localPath else {
      throw FileUploadError.invalidVideo
    }

    let localUrl = FileHelpers.getLocalCacheDirectory(for: .videos).appendingPathComponent(localPath)
    let fileName = localUrl.lastPathComponent
    let mimeType = MIMEType(text: FileHelpers.getMimeType(for: localUrl))

    // Ensure we have required metadata before hitting the API
    let (width, height, duration) = try await getValidatedVideoMetadata(
      from: resolvedVideoInfo,
      localUrl: localUrl
    )
    guard uploadResetTask == nil, uploadSessionGeneration == startingSessionGeneration else {
      throw FileUploadError.uploadCancelled
    }

    let uploadId = getUploadId(videoId: localVideoId)
    publishProcessingUnlessRunning(uploadId: uploadId)

    let thumbnailPayload = try? thumbnailData(from: resolvedVideoInfo.thumbnail)
    let videoMetadata = ApiClient.VideoUploadMetadata(
      width: width,
      height: height,
      duration: duration,
      thumbnail: thumbnailPayload?.0,
      thumbnailMimeType: thumbnailPayload?.1,
      isAnimated: resolvedVideoInfo.video.isAnimated,
      hasAudio: resolvedVideoInfo.video.hasAudio
    )
    return (.video(resolvedVideoInfo), (localUrl, mimeType.text, fileName), videoMetadata, localVideoId)
  }

  public func uploadDocument(
    documentInfo: DocumentInfo
  ) async throws -> Int64 {
    guard uploadResetTask == nil else { throw FileUploadError.uploadCancelled }
    let source = try Self.documentSource(documentInfo)
    try await startUpload(
      media: .document(documentInfo),
      localUrl: source.url,
      mimeType: source.mimeType,
      fileName: source.fileName
    )

    guard let localId = documentInfo.document.id else { throw FileUploadError.invalidDocumentId }
    return localId
  }

  public func uploadVoice(
    voiceContent: Client_MessageVoiceContent
  ) async throws -> Int64 {
    guard uploadResetTask == nil else { throw FileUploadError.uploadCancelled }
    let localVoiceId = voiceContent.voiceID
    guard localVoiceId != 0 else {
      throw FileUploadError.invalidVoiceId
    }

    guard let localPath = voiceContent.localRelativePath.nilIfEmpty else {
      throw FileUploadError.invalidVoice
    }

    let localURL = FileHelpers.getLocalCacheDirectory(for: .voices).appendingPathComponent(localPath)
    let fileName = localURL.lastPathComponent
    guard let mimeType = voiceContent.mimeType.nilIfEmpty else {
      throw FileUploadError.invalidVoice
    }

    let metadata = ApiClient.VoiceUploadMetadata(
      duration: Int(voiceContent.duration),
      waveform: voiceContent.waveform
    )

    let uploadId = getUploadId(voiceId: localVoiceId)
    publishProcessingUnlessRunning(uploadId: uploadId)

    try await startUpload(
      media: .voice(voiceContent),
      localUrl: localURL,
      mimeType: mimeType,
      fileName: fileName,
      voiceMetadata: metadata
    )

    return localVoiceId
  }

  /// Starts uploading an attachment while its message is still being written. Every byte moves,
  /// but the finish waits for the send (`startUpload` for the same media), so the server keeps the
  /// upload unfinished: removing the attachment (`cancel(media:accountToken:)`) deletes what it has.
  /// Videos and documents too where the server takes their thumbnail at finish (see `startsEarly`),
  /// a video encoding now rather than at Send. Does nothing with early upload off or already
  /// uploading.
  public func startEarlyUpload(media: FileMediaItem) async {
    guard EarlyUploadSettings.isEnabled, uploadResetTask == nil, Auth.shared.getCurrentUserId() != nil else {
      return
    }
    do {
      let source: (url: URL, mimeType: String, fileName: String)
      var videoMetadata: ApiClient.VideoUploadMetadata?
      var uploadMedia = media
      switch media {
      case let .photo(photo): source = try Self.photoSource(photo)
      case let .document(document) where Self.startsEarly(media):
        source = try Self.documentSource(document)
      case let .video(video) where Self.startsEarly(media):
        let prepared = try await videoUpload(video)
        (uploadMedia, source, videoMetadata) = (prepared.media, prepared.source, prepared.metadata)
      case .document, .video, .voice: return
      }
      try await startUpload(
        media: uploadMedia,
        localUrl: source.url,
        mimeType: source.mimeType,
        fileName: source.fileName,
        priority: .utility,
        videoMetadata: videoMetadata,
        finishGate: NativeUploadFinishGate()
      )
    } catch {
      Log.shared.debug("[FileUploader] Early upload not started: \(error)")
    }
  }

  /// Cancels an upload only while it still waits for its send (started at attach); the server then
  /// deletes what it has. One a send already took over keeps going.
  public func cancelEarlyUpload(uploadId: String) {
    guard earlyFinishGates[uploadId] != nil else { return }
    cancel(uploadId: uploadId)
  }

  /// Whether `media` uploads while its message is written (see `startEarlyUpload(media:)`). A video
  /// or document names its thumbnail at finish, which only servers seen to take it get.
  public nonisolated static func startsEarly(_ media: FileMediaItem) -> Bool {
    guard EarlyUploadSettings.isEnabled else { return false }
    switch media {
    case .photo: return true
    case .video: return DurableUploadCoordinator.shared.acceptsThumbnailAtFinish
    case let .document(document):
      if document.thumbnail != nil { return DurableUploadCoordinator.shared.acceptsThumbnailAtFinish }
      // One that may still get a thumbnail waits for Send, where it has it.
      guard let url = try? documentSource(document).url else { return false }
      return !DocumentThumbnailIntegration.canAttemptGeneration(at: url)
    case .voice: return false
    }
  }

  public func startUpload(
    media: FileMediaItem,
    localUrl: URL,
    mimeType: String,
    fileName: String,
    priority: TaskPriority = .userInitiated,
    videoMetadata: ApiClient.VideoUploadMetadata? = nil,
    voiceMetadata: ApiClient.VoiceUploadMetadata? = nil
  ) async throws {
    try await startUpload(
      media: media,
      localUrl: localUrl,
      mimeType: mimeType,
      fileName: fileName,
      priority: priority,
      videoMetadata: videoMetadata,
      voiceMetadata: voiceMetadata,
      finishGate: nil
    )
  }

  private func startUpload(
    media: FileMediaItem,
    localUrl: URL,
    mimeType: String,
    fileName: String,
    priority: TaskPriority,
    videoMetadata: ApiClient.VideoUploadMetadata? = nil,
    voiceMetadata: ApiClient.VoiceUploadMetadata? = nil,
    finishGate: NativeUploadFinishGate?
  ) async throws {
    guard uploadResetTask == nil else { throw FileUploadError.uploadCancelled }

    let type: MessageFileType
    let uploadId: String

    switch media {
      case let .photo(photoInfo):
        guard let localPhotoId = photoInfo.photo.id else {
          throw FileUploadError.invalidPhotoId
        }
        uploadId = getUploadId(photoId: localPhotoId)
        type = .photo
      case let .video(videoInfo):
        guard let localVideoId = videoInfo.video.id else {
          throw FileUploadError.invalidVideoId
        }

        uploadId = getUploadId(videoId: localVideoId)
        type = .video
      case let .document(documentInfo):
        guard let localDocumentId = documentInfo.document.id else {
          throw FileUploadError.invalidDocumentId
        }
        uploadId = getUploadId(documentId: localDocumentId)
        type = .document
      case let .voice(voiceContent):
        uploadId = getUploadId(voiceId: voiceContent.voiceID)
        type = .voice
    }

    if let cancellation = cancellationTasks[uploadId] {
      await cancellation.value
      try Task.checkCancellation()
      guard uploadResetTask == nil else { throw FileUploadError.uploadCancelled }
    }

    // Check if upload already exists
    if uploadTasks[uploadId] != nil {
      if finishGate == nil, let early = earlyFinishGates.removeValue(forKey: uploadId) {
        // The send takes over the upload its attachment started; progress carries on.
        early.open()
        return
      }
      Log.shared.warning("[FileUploader] Upload already in progress for \(uploadId)")
      throw FileUploadError.uploadAlreadyInProgress
    }

    if finishedUploads[uploadId] != nil {
      Log.shared.warning("[FileUploader] Upload already completed for \(uploadId)")
      let latest = latestProgress[uploadId]
      let totalBytes = max(latest?.totalBytes ?? 0, latest?.bytesSent ?? 0)
      publishProgress(uploadId: uploadId, progress: .completed(id: uploadId, totalBytes: totalBytes))
      return
    }

    prepareForActiveUpload(uploadId: uploadId)

    let metadata = videoMetadata
    let resolvedVoiceMetadata = voiceMetadata
    let token = UUID()
    activeUploadTokens[uploadId] = token
    if let finishGate { earlyFinishGates[uploadId] = finishGate }
    let task = Task<UploadResult, any Error>(priority: priority) {
      try await FileUploader.shared.performUpload(
        uploadId: uploadId,
        token: token,
        media: media,
        localUrl: localUrl,
        mimeType: mimeType,
        fileName: fileName,
        type: type,
        videoMetadata: metadata,
        voiceMetadata: resolvedVoiceMetadata,
        finishGate: finishGate
      )
    }

    // Register the task
    registerTask(uploadId: uploadId, token: token, task: task, priority: priority)
  }

  private func performUpload(
    uploadId: String,
    token: UUID,
    media: FileMediaItem,
    localUrl: URL,
    mimeType: String,
    fileName: String,
    type: MessageFileType,
    videoMetadata: ApiClient.VideoUploadMetadata?,
    voiceMetadata: ApiClient.VoiceUploadMetadata?,
    finishGate: NativeUploadFinishGate? = nil
  ) async throws -> UploadResult {
    try ensureActiveUpload(uploadId: uploadId, token: token)
    Log.shared.debug("[FileUploader] Starting upload for \(uploadId)")

    var uploadUrl = localUrl
    var uploadMimeType = mimeType
    var uploadFileName = fileName
    var resolvedVideoMetadata = videoMetadata
    var resolvedVoiceMetadata = voiceMetadata
    var temporaryArtifacts: [URL] = []
    /// A video re-encoding while it uploads; see `startLiveVideo`.
    var liveVideo: (encode: LiveVideoEncode, source: NativeLiveUploadSource, keepForRetry: KeepForRetry)?

    // Open the upload connection while the file is prepared below (a video encodes for seconds),
    // so the first part doesn't also wait for its handshake.
    DurableUploadCoordinator.shared.prewarmTransport()
    // A video's or document's thumbnail is ready before any processing, so it uploads while the
    // file is prepared rather than after it; the main upload's create names it.
    let thumbnail: ApiClient.ThumbnailUploadMetadata? = switch media {
      case .video:
        videoMetadata?.thumbnail.map {
          ApiClient.ThumbnailUploadMetadata(
            data: $0,
            mimeType: videoMetadata?.thumbnailMimeType ?? MIMEType(text: "image/jpeg")
          )
        }
      case let .document(documentInfo):
        Self.thumbnailUploadMetadata(from: documentInfo.thumbnail)
      case .photo, .voice:
        nil
    }
    // An upload started at attach names its thumbnail at finish, where the server takes that, so the
    // file doesn't wait for the thumbnail; both wait for Send, so removing the attachment deletes both.
    let thumbnailAtFinish: Task<String?, any Error>? =
      finishGate != nil && thumbnail != nil && DurableUploadCoordinator.shared.acceptsThumbnailAtFinish
        ? Task { try await Self.uploadThumbnail(thumbnail, uploadId: uploadId, finishGate: finishGate) }
        : nil
    // It isn't a child task: any exit before the file's transfer finishes (the attachment removed
    // while the video encodes, a failed encode) must cancel it, or it waits on the gate forever.
    var thumbnailHandedOff = false
    defer { if !thumbnailHandedOff { thumbnailAtFinish?.cancel() } }
    async let uploadedThumbnailFileUniqueID = Self.uploadThumbnail(
      thumbnailAtFinish == nil ? thumbnail : nil,
      uploadId: uploadId
    )

    switch media {
    case .photo:
      publishProgress(uploadId: uploadId, progress: .processing(id: uploadId))
      // A retry or resume reuses the body staged by the first attempt instead of compressing
      // again. The key is owner-scoped like the coordinator's, and size checks read the staged body.
      if let owner = Auth.shared.getCurrentUserId() {
        let logicalID = "\(owner):\(uploadId)"
        if let staged = await FileNativeUploadStagingStore.shared.stagedBody(logicalID: logicalID) {
          // An older build could stage the untouched photo when its compression failed. Reuse only
          // a prepared body; otherwise drop it (staging would hand it back), so this upload starts
          // over from a prepared one under a new identity, which follows the body's hash.
          if !MediaSendPreparation.photoNeedsPreparation(at: staged) {
            uploadUrl = staged
            // Named and typed like the attempt that staged it, which the server checks against the
            // same upload: one that had to prepare the photo sent its prepared format.
            if MediaSendPreparation.photoNeedsPreparation(at: localUrl),
               let format = MediaSendPreparation.preparedFormat(at: staged)
            {
              uploadMimeType = format.toMimeType()
              uploadFileName = (fileName as NSString).deletingPathExtension + format.toExt()
            }
            break
          }
          await FileNativeUploadStagingStore.shared.discard(logicalID: logicalID)
        }
      }
      // Photos are prepared when attached, so this is normally a header read. Anything still too
      // large or carrying camera, place or time details (a draft from an older build) is prepared
      // here, before staging and hashing; it is never uploaded as it is.
      if MediaSendPreparation.photoNeedsPreparation(at: localUrl) {
        let prepared = try await Task.detached(priority: .userInitiated) {
          try MediaSendPreparation.preparePhoto(.file(localUrl))
        }.value
        let preparedURL = FileHelpers.getTrueTemporaryDirectory()
          .appendingPathComponent("inline-upload-photo-\(UUID().uuidString)\(prepared.format.toExt())")
        try prepared.data.write(to: preparedURL, options: .atomic)
        temporaryArtifacts.append(preparedURL)
        uploadUrl = preparedURL
        uploadMimeType = prepared.format.toMimeType()
        uploadFileName = (fileName as NSString).deletingPathExtension + prepared.format.toExt()
      }
    case .video:
      if let live = try await startLiveVideo(uploadId: uploadId, localUrl: localUrl, metadata: videoMetadata) {
        uploadUrl = live.encode.url
        uploadMimeType = "video/mp4"
        uploadFileName = "\(uploadId).mp4"
        resolvedVideoMetadata = live.metadata
        temporaryArtifacts.append(live.encode.url)
        liveVideo = (live.encode, live.source, live.keepForRetry)
        break
      }
      let prepared = try await prepareVideoForUpload(
        uploadId: uploadId,
        localUrl: localUrl,
        inputMimeType: mimeType,
        metadata: videoMetadata
      )
      uploadUrl = prepared.url
      uploadMimeType = prepared.mimeType
      uploadFileName = prepared.fileName
      resolvedVideoMetadata = prepared.metadata
      if prepared.cleanupAfterUpload {
        temporaryArtifacts.append(prepared.url)
      }
    case .document:
      break
    case let .voice(voiceContent):
      resolvedVoiceMetadata = ApiClient.VoiceUploadMetadata(
        duration: Int(voiceContent.duration),
        waveform: voiceContent.waveform
      )
    }

    let liveEncode = liveVideo?.encode
    defer {
      // A live encode still running is stopped before its output is removed.
      liveEncode?.result.cancel()
      for url in temporaryArtifacts where FileManager.default.fileExists(atPath: url.path) {
        try? FileManager.default.removeItem(at: url)
      }
    }

    try Task.checkCancellation()
    try ensureActiveUpload(uploadId: uploadId, token: token)

    // A live video's size is known only when it's encoded; progress then follows the upload's own
    // totals, which grow with the file.
    let uploadSizeBytes = liveVideo == nil ? Int64(FileHelpers.getFileSize(at: uploadUrl)) : 0
    publishProgress(
      uploadId: uploadId,
      progress: .uploading(id: uploadId, bytesSent: 0, totalBytes: uploadSizeBytes)
    )

    // upload file with progress tracking
    let progressHandler = FileUploader.progressHandler(
      for: uploadId,
      token: token,
      logicalTotalBytes: uploadSizeBytes
    )

    let thumbnailFileUniqueID = try await uploadedThumbnailFileUniqueID

    let kind: InlineProtocol.UploadKind
    let nativeMetadata: CreateUploadInput.OneOf_Metadata?
    switch type {
    case .photo:
      kind = .photo
      nativeMetadata = nil
    case .document:
      kind = .document
      nativeMetadata = nil
    case .video:
      guard let metadata = resolvedVideoMetadata else {
        throw FileUploadError.invalidVideoMetadata
      }
      var video = UploadVideoMetadata()
      video.width = UInt32(metadata.width)
      video.height = UInt32(metadata.height)
      video.duration = UInt32(metadata.duration)
      video.isAnimated = metadata.isAnimated
      if let hasAudio = metadata.hasAudio { video.hasAudio_p = hasAudio }
      kind = .video
      nativeMetadata = .video(video)
    case .voice:
      guard let metadata = resolvedVoiceMetadata else { throw FileUploadError.invalidVoice }
      var voice = UploadVoiceMetadata()
      voice.duration = UInt32(max(0, metadata.duration))
      voice.waveform = metadata.waveform
      kind = .voice
      nativeMetadata = .voice(voice)
    }

    var finishThumbnail: (@Sendable () async throws -> String?)?
    if let thumbnailAtFinish {
      finishThumbnail = { @Sendable () async throws -> String? in try await thumbnailAtFinish.value }
    }
    let resolvedFinishThumbnail = finishThumbnail
    let liveSource = liveVideo?.source
    let fallbackVideo = liveVideo.map {
      (encode: $0.encode, metadata: resolvedVideoMetadata, source: localUrl, keepForRetry: $0.keepForRetry)
    }
    let request = NativeMediaUploadRequest(
      logicalID: uploadId,
      fileURL: uploadUrl,
      fileName: uploadFileName,
      mimeType: uploadMimeType,
      kind: kind,
      thumbnailFileUniqueID: thumbnailFileUniqueID,
      metadata: nativeMetadata,
      finishGate: finishGate,
      thumbnailAtFinish: resolvedFinishThumbnail,
      liveSource: liveSource
    )
    let transferTask = Task.detached(priority: .userInitiated) {
      let progress: @Sendable (Int64, Int64) -> Void = { sent, total in
        progressHandler(
          ApiClient.UploadTransferProgress(
            bytesSent: sent,
            totalBytes: total,
            fractionCompleted: total > 0 ? Double(sent) / Double(total) : 0
          )
        )
      }
      do {
        return try await DurableUploadCoordinator.shared.upload(request, progress: progress)
      } catch {
        // A live upload that failed (the encoder touched bytes already sent, a dropped connection)
        // goes again as the finished file. An encode that failed fails it.
        guard let fallbackVideo, !(error is CancellationError), !Task.isCancelled else { throw error }
        let finished: VideoCompressionResult
        do {
          finished = try await fallbackVideo.encode.result.value
        } catch is CancellationError {
          throw CancellationError()
        } catch {
          // The streaming encode failed: the full preparation, with its export-preset fallback.
          let content = await VideoCompressor.content(of: fallbackVideo.source)
          finished = try await VideoCompressor.shared.compressVideo(
            at: fallbackVideo.source, options: .upload(for: content)
          )
        }
        defer { if finished.url != fallbackVideo.encode.url { try? FileManager.default.removeItem(at: finished.url) } }
        Log.shared.warning("[FileUploader] Live video upload failed; uploading the encoded file: \(error)")
        // The failed upload dropped what the encode staged for a retry. The upload below stages
        // this same body again, and keeps it if it fails too.
        await fallbackVideo.keepForRetry(finished)
        var video = UploadVideoMetadata()
        video.width = UInt32(finished.width)
        video.height = UInt32(finished.height)
        video.duration = UInt32(finished.duration)
        video.isAnimated = fallbackVideo.metadata?.isAnimated ?? false
        if let hasAudio = fallbackVideo.metadata?.hasAudio { video.hasAudio_p = hasAudio }
        return try await DurableUploadCoordinator.shared.upload(
          NativeMediaUploadRequest(
            logicalID: request.logicalID,
            fileURL: finished.url,
            fileName: request.fileName,
            mimeType: request.mimeType,
            kind: request.kind,
            thumbnailFileUniqueID: request.thumbnailFileUniqueID,
            metadata: .video(video),
            finishGate: request.finishGate,
            thumbnailAtFinish: request.thumbnailAtFinish
          ),
          progress: progress
        )
      }
    }
    let complete: UploadComplete
    do {
      complete = try await withTaskCancellationHandler {
        try await transferTask.value
      } onCancel: {
        transferTask.cancel()
        thumbnailAtFinish?.cancel()
      }
    } catch {
      // A held thumbnail left behind would stay on the server until it expires.
      thumbnailAtFinish?.cancel()
      throw error
    }
    thumbnailHandedOff = true
    try Task.checkCancellation()
    try ensureActiveUpload(uploadId: uploadId, token: token)

    let result: UploadFileResult
    switch complete.media {
    case let .photo(photo):
      result = UploadFileResult(
        fileUniqueId: complete.fileUniqueID,
        photoId: photo.id,
        videoId: nil,
        documentId: nil,
        voiceId: nil
      )
    case let .video(video):
      result = UploadFileResult(
        fileUniqueId: complete.fileUniqueID,
        photoId: nil,
        videoId: video.id,
        documentId: nil,
        voiceId: nil
      )
    case let .document(document):
      result = UploadFileResult(
        fileUniqueId: complete.fileUniqueID,
        photoId: nil,
        videoId: nil,
        documentId: document.id,
        voiceId: nil
      )
    case let .voice(voice):
      result = UploadFileResult(
        fileUniqueId: complete.fileUniqueID,
        photoId: nil,
        videoId: nil,
        documentId: nil,
        voiceId: voice.id
      )
    case nil:
      throw NativeMediaUploadError.unexpectedResponse
    }

    // TODO: Set compressed file in db if it was created

    // return IDs
    let result_ = UploadResult(
      photoId: result.photoId,
      videoId: result.videoId,
      documentId: result.documentId,
      voiceId: result.voiceId
    )

    // Update database with new ID
    do {
      try await updateDatabaseWithServerIds(media: media, result: result)
      try Task.checkCancellation()
      try ensureActiveUpload(uploadId: uploadId, token: token)
      Log.shared.debug("[FileUploader] Successfully updated database for \(uploadId)")

      // Store result after successful database update
      storeUploadResult(uploadId: uploadId, result: result_)
      publishProgress(uploadId: uploadId, progress: .completed(id: uploadId, totalBytes: uploadSizeBytes))
    } catch {
      if Self.isCancellation(error) {
        throw error
      }
      Log.shared.error(
        "[FileUploader] Failed to update database with new server ID for \(uploadId)",
        error: error
      )
      throw FileUploadError.failedToSave
    }

    return result_
  }

  private func storeUploadResult(uploadId: String, result: UploadResult) {
    finishedUploads[uploadId] = result
  }

  private func prepareForActiveUpload(uploadId: String) {
    terminalStateKeys.remove(uploadId)
    inactivePublisherKeys.remove(uploadId)
    latestProgress.removeValue(forKey: uploadId)
  }

  private func releaseCancelledUploadState(uploadId: String) {
    activeUploadTokens.removeValue(forKey: uploadId)
    uploadTasks.removeValue(forKey: uploadId)
    earlyFinishGates.removeValue(forKey: uploadId)
    cleanupTasks.removeValue(forKey: uploadId)
    progressHandlers.removeValue(forKey: uploadId)
    finishedUploads.removeValue(forKey: uploadId)
    latestProgress.removeValue(forKey: uploadId)
    finishProgressPublisher(uploadId: uploadId)
    terminalStateKeys.remove(uploadId)
    inactivePublisherKeys.remove(uploadId)
  }

  private func ensureActiveUpload(uploadId: String, token: UUID) throws {
    guard activeUploadTokens[uploadId] == token else {
      throw CancellationError()
    }
  }

  private static func isCancellation(_ error: Error) -> Bool {
    if error is CancellationError { return true }
    if let uploadError = error as? FileUploadError, case .uploadCancelled = uploadError { return true }
    let nsError = error as NSError
    return nsError.domain == NSURLErrorDomain && nsError.code == NSURLErrorCancelled
  }

  // MARK: - Task Control

  public func cancel(uploadId: String) {
    Log.shared.debug("[FileUploader] Cancelling upload for \(uploadId)")

    if finishedUploads[uploadId] != nil || latestProgress[uploadId]?.stage == .completed {
      return
    }

    if let taskInfo = uploadTasks[uploadId] {
      // An upload held for its send is unfinished on the server, so canceling deletes it there.
      earlyFinishGates.removeValue(forKey: uploadId)
      taskInfo.task.cancel()
      releaseCancelledUploadState(uploadId: uploadId)
      let cancellation = Task {
        _ = try? await taskInfo.task.value
        self.cancellationTasks.removeValue(forKey: uploadId)
      }
      cancellationTasks[uploadId] = cancellation
    }
  }

  public func cancelVideoUpload(videoLocalId: Int64) {
    cancel(uploadId: getUploadId(videoId: videoLocalId))
  }

  public func cancelDocumentUpload(documentLocalId: Int64) {
    cancel(uploadId: getUploadId(documentId: documentLocalId))
  }

  public func cancelVoiceUpload(voiceLocalId: Int64) {
    cancel(uploadId: getUploadId(voiceId: voiceLocalId))
  }

  public func cancel(media: FileMediaItem, accountToken: AuthAccountMutationToken) throws {
    try Auth.shared.handle.validateAccountMutation(accountToken)
    switch media {
    case let .photo(photo):
      if let id = photo.photo.id { cancel(uploadId: getUploadId(photoId: id)) }
    case let .video(video):
      if let id = video.video.id { cancelVideoUpload(videoLocalId: id) }
    case let .document(document):
      if let id = document.document.id { cancelDocumentUpload(documentLocalId: id) }
    case let .voice(voice): cancelVoiceUpload(voiceLocalId: voice.voiceID)
    }
  }

  /// How far a media item's upload has come, from 0 to 1; nil before its upload reports.
  public func uploadFraction(for media: FileMediaItem) -> Double? {
    let uploadId: String? = switch media {
    case let .photo(photo): photo.photo.id.map { getUploadId(photoId: $0) }
    // A send may carry a video before its local row id is known; the send resolves it the same way.
    case let .video(video): (try? resolveLocalVideoId(for: video.video)).map { getUploadId(videoId: $0) }
    case let .document(document): document.document.id.map { getUploadId(documentId: $0) }
    case let .voice(voice): getUploadId(voiceId: voice.voiceID)
    }
    return uploadId.flatMap { currentProgress(for: $0)?.fractionCompleted }
  }

  /// `uploadFraction(for:)` for several items in one call.
  public func uploadFractions(for media: [FileMediaItem]) -> [Double?] {
    media.map { uploadFraction(for: $0) }
  }

  public func cancelAll() async {
    if let uploadResetTask {
      await uploadResetTask.value
      return
    }
    uploadSessionGeneration &+= 1

    Log.shared.debug("[FileUploader] Cancelling all uploads")

    earlyFinishGates.removeAll()
    let tasks = uploadTasks.values.map(\.task)
    let pendingCancellations = Array(cancellationTasks.values)
    let cleanupMonitors = Array(cleanupTasks.values)
    for (uploadId, taskInfo) in uploadTasks {
      taskInfo.task.cancel()
      finishProgressPublisher(uploadId: uploadId)
    }

    activeUploadTokens.removeAll()
    uploadTasks.removeAll()
    cleanupTasks.removeAll()
    progressHandlers.removeAll()
    finishedUploads.removeAll()
    latestProgress.removeAll()
    for uploadId in Array(progressPublishers.keys) {
      finishProgressPublisher(uploadId: uploadId)
    }
    progressPublishers.removeAll()
    terminalStateKeys.removeAll()
    inactivePublisherKeys.removeAll()

    let reset = Task {
      for cancellation in pendingCancellations { await cancellation.value }
      for task in tasks {
        _ = try? await task.value
      }
      for monitor in cleanupMonitors {
        await monitor.value
      }
    }
    uploadResetTask = reset
    await reset.value
    uploadResetTask = nil
  }

  func retainedProgressPublisherCount() -> Int {
    progressPublishers.count
  }

  func publishProgressForTesting(_ progress: UploadProgressSnapshot) {
    publishProgress(uploadId: progress.id, progress: progress)
  }

  // MARK: - Status Queries

  public func getUploadStatus(for uploadId: String) -> UploadStatus {
    if let latest = latestProgress[uploadId] {
      switch latest.stage {
      case .processing, .uploading:
        return .inProgress(latest)
      case .completed:
        return .completed
      case .failed:
        return .failed
      }
    }

    if finishedUploads[uploadId] != nil {
      return .completed
    }

    return .notFound
  }

  // MARK: - Database Updates

  private func updateDatabaseWithServerIds(media: FileMediaItem, result: UploadFileResult) async throws {
    switch media {
      case let .photo(photoInfo):
        if let serverId = result.photoId {
          try await AppDatabase.shared.dbWriter.write { db in
            try AppDatabase.updatePhotoWithServerId(db, localPhoto: photoInfo.photo, serverId: serverId)
          }
        }
      case let .video(videoInfo):
        if let serverId = result.videoId {
          try await AppDatabase.shared.dbWriter.write { db in
            try AppDatabase.updateVideoWithServerId(db, localVideo: videoInfo.video, serverId: serverId)
          }
        }

        if let serverThumbId = result.photoId, let localThumb = videoInfo.thumbnail?.photo {
          try await AppDatabase.shared.dbWriter.write { db in
            try AppDatabase.updatePhotoWithServerId(db, localPhoto: localThumb, serverId: serverThumbId)
          }
        }
      case let .document(documentInfo):
        if let serverId = result.documentId {
          try await AppDatabase.shared.dbWriter.write { db in
            try AppDatabase.updateDocumentWithServerId(
              db,
              localDocument: documentInfo.document,
              serverId: serverId
            )
          }
        }
        if let serverThumbId = result.photoId, let localThumb = documentInfo.thumbnail?.photo {
          try await AppDatabase.shared.dbWriter.write { db in
            try AppDatabase.updatePhotoWithServerId(db, localPhoto: localThumb, serverId: serverThumbId)
          }
        }
      case .voice:
        break
    }
  }

  // MARK: - Helpers

  /// Uploads a send's thumbnail and returns its file ID, or nil when it has none.
  private nonisolated static func uploadThumbnail(
    _ thumbnail: ApiClient.ThumbnailUploadMetadata?,
    uploadId: String,
    finishGate: NativeUploadFinishGate? = nil
  ) async throws -> String? {
    guard let thumbnail else { return nil }
    let url = FileHelpers.getTrueTemporaryDirectory()
      .appendingPathComponent("inline-upload-thumbnail-\(UUID().uuidString)")
    try thumbnail.data.write(to: url, options: .atomic)
    defer { try? FileManager.default.removeItem(at: url) }
    let complete = try await DurableUploadCoordinator.shared.upload(
      NativeMediaUploadRequest(
        logicalID: "\(uploadId):thumbnail",
        fileURL: url,
        fileName: "thumbnail.jpg",
        mimeType: thumbnail.mimeType.text,
        kind: .photo,
        finishGate: finishGate
      ),
      progress: { _, _ in }
    )
    return complete.fileUniqueID
  }

  private static func thumbnailUploadMetadata(from thumbnail: PhotoInfo?) -> ApiClient.ThumbnailUploadMetadata? {
    guard let thumbnail,
          let size = thumbnail.bestPhotoSize(),
          let localPath = size.localPath
    else {
      return nil
    }

    let url = FileCache.getUrl(for: .photos, localPath: localPath)
    guard let data = try? Data(contentsOf: url) else { return nil }
    let mimeType = thumbnail.photo.format == .png ? "image/png" : "image/jpeg"
    return ApiClient.ThumbnailUploadMetadata(data: data, mimeType: MIMEType(text: mimeType))
  }

  private func getUploadId(photoId: Int64) -> String {
    "photo_\(photoId)"
  }

  private func getUploadId(videoId: Int64) -> String {
    "video_\(videoId)"
  }

  private func getUploadId(documentId: Int64) -> String {
    "document_\(documentId)"
  }

  private func getUploadId(voiceId: Int64) -> String {
    "voice_\(voiceId)"
  }

  private struct PreparedVideoUploadPayload {
    let url: URL
    let fileName: String
    let mimeType: String
    let metadata: ApiClient.VideoUploadMetadata
    let cleanupAfterUpload: Bool
  }

  /// Starts re-encoding a video so it uploads while it encodes, where the server takes a video's size
  /// at finish (`DurableUploadCoordinator.acceptsSizeAtFinish`). Nil (prepare as usual) when the
  /// server doesn't, an earlier attempt already prepared the video, or the source would only be
  /// remuxed, which takes moments. The source learns when encoding ends.
  private func startLiveVideo(
    uploadId: String,
    localUrl: URL,
    metadata: ApiClient.VideoUploadMetadata?
  ) async throws -> (
    encode: LiveVideoEncode,
    source: NativeLiveUploadSource,
    metadata: ApiClient.VideoUploadMetadata,
    keepForRetry: KeepForRetry
  )? {
    guard DurableUploadCoordinator.shared.acceptsSizeAtFinish else { return nil }
    let owner = try Auth.shared.handle.beginAccountMutation()
    let logicalID = "\(owner.userID):\(uploadId)"
    if let (_, prepared) = try? await FileNativeUploadStagingStore.shared.preparedVideo(logicalID: logicalID),
       prepared.version == FileNativeUploadStagingStore.PreparedVideo.currentVersion
    {
      return nil
    }
    publishProgress(uploadId: uploadId, progress: .processing(id: uploadId))
    let resolved = try await resolveVideoUploadMetadata(localUrl: localUrl, fallback: metadata)
    let content = await VideoCompressor.content(of: localUrl)
    let encode: LiveVideoEncode?
    do {
      encode = try await VideoCompressor.shared.startLiveCompression(at: localUrl, options: .upload(for: content))
    } catch is CancellationError {
      throw FileUploadError.uploadCancelled
    } catch {
      // The usual preparation tries again, with its fallbacks.
      return nil
    }
    guard let encode else { return nil }
    let source = NativeLiveUploadSource()
    let keepForRetry: KeepForRetry = { finished in
      await Self.keepForRetry(finished, uploadId: uploadId, logicalID: logicalID, owner: owner)
    }
    Task.detached {
      do {
        let finished = try await encode.result.value
        // Before the upload can finish, which then drops it: a retry uploads this file rather
        // than encode the video again.
        await keepForRetry(finished)
        source.finish()
      } catch {
        source.fail(error)
      }
    }
    return (encode, source, ApiClient.VideoUploadMetadata(
      width: encode.width,
      height: encode.height,
      duration: encode.duration,
      thumbnail: resolved.thumbnail,
      thumbnailMimeType: resolved.thumbnailMimeType,
      isAnimated: resolved.isAnimated,
      hasAudio: resolved.hasAudio
    ), keepForRetry)
  }

  typealias KeepForRetry = @Sendable (VideoCompressionResult) async -> Void

  /// Stages a finished live encode as this upload's prepared video, which `prepareVideoForUpload`
  /// reuses. Without it a retry would encode the video again.
  private static func keepForRetry(
    _ video: VideoCompressionResult,
    uploadId: String,
    logicalID: String,
    owner: AuthAccountMutationToken
  ) async {
    let store = FileNativeUploadStagingStore.shared
    do {
      try Auth.shared.handle.validateAccountMutation(owner)
      _ = try await store.stage(logicalID: logicalID, sourceURL: video.url)
      try await store.recordPreparedVideo(.init(
        fileName: "\(uploadId).mp4", mimeType: "video/mp4", width: video.width, height: video.height,
        duration: video.duration, version: FileNativeUploadStagingStore.PreparedVideo.currentVersion
      ), logicalID: logicalID)
    } catch {
      await store.discard(logicalID: logicalID)
    }
  }

  private func prepareVideoForUpload(
    uploadId: String,
    localUrl: URL,
    inputMimeType: String,
    metadata: ApiClient.VideoUploadMetadata?
  ) async throws -> PreparedVideoUploadPayload {
    publishProgress(uploadId: uploadId, progress: .processing(id: uploadId))
    let owner = try Auth.shared.handle.beginAccountMutation()
    let logicalID = "\(owner.userID):\(uploadId)"
    // Older builds staged the untouched video when compression wasn't needed or failed. Reuse only
    // a body this build prepared; drop anything else (staging would hand it back), so the upload
    // starts over from a prepared one under a new identity, which follows the body's hash.
    let staged = try? await FileNativeUploadStagingStore.shared.preparedVideo(logicalID: logicalID)
    if let (stagedURL, prepared) = staged, prepared.version == FileNativeUploadStagingStore.PreparedVideo.currentVersion {
      try Auth.shared.handle.validateAccountMutation(owner)
      return PreparedVideoUploadPayload(
        url: stagedURL, fileName: prepared.fileName, mimeType: prepared.mimeType,
        metadata: ApiClient.VideoUploadMetadata(
          width: prepared.width, height: prepared.height, duration: prepared.duration,
          thumbnail: metadata?.thumbnail, thumbnailMimeType: metadata?.thumbnailMimeType,
          isAnimated: metadata?.isAnimated ?? false, hasAudio: metadata?.hasAudio
        ), cleanupAfterUpload: false
      )
    }
    await FileNativeUploadStagingStore.shared.discard(logicalID: logicalID)
    let prepared = try await prepareVideoForUploadUnstaged(
      uploadId: uploadId, localUrl: localUrl, inputMimeType: inputMimeType, metadata: metadata
    )
    do {
      try Auth.shared.handle.validateAccountMutation(owner)
      try await FileNativeUploadStagingStore.shared.recordPreparedVideo(.init(
        fileName: prepared.fileName, mimeType: prepared.mimeType, width: prepared.metadata.width,
        height: prepared.metadata.height, duration: prepared.metadata.duration,
        version: FileNativeUploadStagingStore.PreparedVideo.currentVersion
      ), logicalID: logicalID)
      return prepared
    } catch {
      if prepared.cleanupAfterUpload { try? FileManager.default.removeItem(at: prepared.url) }
      throw error
    }
  }

  private func prepareVideoForUploadUnstaged(
    uploadId: String, localUrl: URL, inputMimeType: String, metadata: ApiClient.VideoUploadMetadata?
  ) async throws -> PreparedVideoUploadPayload {
    let resolvedMetadata = try await resolveVideoUploadMetadata(
      localUrl: localUrl,
      fallback: metadata
    )

    // Every video is re-encoded or remuxed into a new file without location or device details;
    // if that fails the upload fails rather than send the original.
    let content = await VideoCompressor.content(of: localUrl)
    do {
      let result = try await VideoCompressor.shared.compressVideo(
        at: localUrl,
        options: .upload(for: content)
      )
      let compressedMetadata = ApiClient.VideoUploadMetadata(
        width: result.width,
        height: result.height,
        duration: result.duration,
        thumbnail: resolvedMetadata.thumbnail,
        thumbnailMimeType: resolvedMetadata.thumbnailMimeType,
        isAnimated: resolvedMetadata.isAnimated,
        hasAudio: resolvedMetadata.hasAudio
      )
      return PreparedVideoUploadPayload(
        url: result.url,
        fileName: "\(uploadId).mp4",
        mimeType: "video/mp4",
        metadata: compressedMetadata,
        cleanupAfterUpload: true
      )
    } catch is CancellationError {
      throw FileUploadError.uploadCancelled
    } catch {
      Log.shared.error("[FileUploader] Video preparation failed for \(uploadId)", error: error)
      throw FileUploadError.invalidVideo
    }
  }

  private func resolveVideoUploadMetadata(
    localUrl: URL,
    fallback: ApiClient.VideoUploadMetadata?
  ) async throws -> ApiClient.VideoUploadMetadata {
    if let fallback, fallback.width > 0, fallback.height > 0, fallback.duration > 0 {
      return fallback
    }

    let (width, height, duration) = try await readVideoMetadata(from: localUrl)
    return ApiClient.VideoUploadMetadata(
      width: width,
      height: height,
      duration: duration,
      thumbnail: fallback?.thumbnail,
      thumbnailMimeType: fallback?.thumbnailMimeType,
      isAnimated: fallback?.isAnimated ?? false,
      hasAudio: fallback?.hasAudio
    )
  }

  func resolveLocalVideoId(
    for video: Video,
    database: AppDatabase? = nil
  ) throws -> Int64 {
    if let id = video.id { return id }

    let database = database ?? AppDatabase.shared

    // Try to fetch the video row by temporary/server videoId
    let fetched: Video? = try database.dbWriter.read { db in
      try Video
        .filter(Video.Columns.videoId == video.videoId)
        .fetchOne(db)
    }

    guard let fetched, let id = fetched.id else {
      throw FileUploadError.invalidVideoId
    }

    return id
  }

  // Nonisolated helper so progress closures don't capture actor-isolated state
  nonisolated static func progressHandler(
    for uploadId: String,
    token: UUID,
    logicalTotalBytes: Int64
  ) -> @Sendable (ApiClient.UploadTransferProgress) -> Void {
    return { transferProgress in
      let snapshot = mapTransferProgress(
        uploadId: uploadId,
        transferProgress: transferProgress,
        logicalTotalBytes: logicalTotalBytes
      )
      Task {
        await FileUploader.shared.updateProgress(uploadId: uploadId, token: token, progress: snapshot)
      }
    }
  }

  nonisolated static func mapTransferProgress(
    uploadId: String,
    transferProgress: ApiClient.UploadTransferProgress,
    logicalTotalBytes: Int64
  ) -> UploadProgressSnapshot {
    let clampedTotal = max(logicalTotalBytes, 0)
    let clampedFraction = min(max(transferProgress.fractionCompleted, 0), 1)

    if clampedTotal > 0 {
      let bytesSent = Int64((Double(clampedTotal) * clampedFraction).rounded(.down))
      return .uploading(id: uploadId, bytesSent: bytesSent, totalBytes: clampedTotal)
    }

    let transferTotal = max(transferProgress.totalBytes, transferProgress.bytesSent)
    let clampedBytes = min(max(0, transferProgress.bytesSent), transferTotal)
    return .uploading(id: uploadId, bytesSent: clampedBytes, totalBytes: transferTotal)
  }

  private func thumbnailData(from photoInfo: PhotoInfo?) throws -> (Data, MIMEType)? {
    guard
      let photoInfo,
      let localPath = photoInfo.sizes.first?.localPath
    else { return nil }

    let url = FileHelpers.getLocalCacheDirectory(for: .photos).appendingPathComponent(localPath)
    let data = try Data(contentsOf: url)
    let mimeType = MIMEType(text: FileHelpers.getMimeType(for: url))
    return (data, mimeType)
  }

  // MARK: - Video Metadata Helpers

  private func getValidatedVideoMetadata(
    from videoInfo: VideoInfo,
    localUrl: URL
  ) async throws -> (Int, Int, Int) {
    var width = videoInfo.video.width ?? 0
    var height = videoInfo.video.height ?? 0
    var duration = videoInfo.video.duration ?? 0

    // Fallback to reading from the file if any value is missing/zero
    if width == 0 || height == 0 || duration == 0 {
      let fileMetadata = try await readVideoMetadata(from: localUrl)
      width = fileMetadata.0
      height = fileMetadata.1
      duration = fileMetadata.2
    }

    // Guard against missing metadata because the server requires them
    guard width > 0, height > 0, duration > 0 else {
      throw FileUploadError.invalidVideoMetadata
    }

    return (width, height, duration)
  }

  private func readVideoMetadata(from localUrl: URL) async throws -> (Int, Int, Int) {
    let assetBox = PreparationAssetBox(AVURLAsset(url: localUrl))
    return try await TransferPreparation.withDeadline(seconds: 30, cancel: { assetBox.asset.cancelLoading() }) {
      let asset = assetBox.asset
      let tracks = try await asset.loadTracks(withMediaType: .video)
      guard let track = tracks.first else {
        throw FileUploadError.invalidVideoMetadata
      }

      let naturalSize = try await track.load(.naturalSize)
      let transform = try await track.load(.preferredTransform)
      let transformedSize = naturalSize.applying(transform)
      let width = Int(abs(transformedSize.width.rounded()))
      let height = Int(abs(transformedSize.height.rounded()))

      let durationTime = try await asset.load(.duration)
      let seconds = CMTimeGetSeconds(durationTime)
      guard seconds.isFinite, seconds > 0, seconds < Double(Int.max) else { throw FileUploadError.invalidVideoMetadata }
      let duration = Int(seconds.rounded())

      guard width > 0, height > 0, duration > 0 else {
        throw FileUploadError.invalidVideoMetadata
      }

      return (width, height, duration)
    }
  }

  // MARK: - Wait for Upload

  public func waitForUpload(photoLocalId id: Int64) async throws -> UploadResult? {
    try await waitForUpload(uploadId: getUploadId(photoId: id))
  }

  public func waitForUpload(videoLocalId id: Int64) async throws -> UploadResult? {
    try await waitForUpload(uploadId: getUploadId(videoId: id))
  }

  public func waitForUpload(documentLocalId id: Int64) async throws -> UploadResult? {
    try await waitForUpload(uploadId: getUploadId(documentId: id))
  }

  public func waitForUpload(voiceLocalId id: Int64) async throws -> UploadResult? {
    try await waitForUpload(uploadId: getUploadId(voiceId: id))
  }

  private func waitForUpload(uploadId: String) async throws -> UploadResult? {
    if let taskInfo = uploadTasks[uploadId] {
      // still in progress
      return try await SendMessageUploadCoordinator.waitForUpload(taskInfo.task)
    } else if let result = finishedUploads[uploadId] {
      // finished
      try Task.checkCancellation()
      return result
    } else {
      // Not running and not finished: the attempt this send joined ended (failed or was
      // cancelled) between joining and waiting. The send retries and starts it again.
      Log.shared.warning("[FileUploader] Upload not running for \(uploadId)")
      throw FileUploadError.uploadNotRunning
    }
  }
}

public enum FileUploadError: Error, LocalizedError, PrivacySafeErrorCategoryProviding {
  case failedToUpload
  case failedToSave
  case invalidPhoto
  case invalidVideo
  case invalidDocument
  case invalidVoice
  case invalidPhotoId
  case invalidDocumentId
  case invalidVideoId
  case invalidVoiceId
  case invalidVideoMetadata
  case uploadAlreadyInProgress
  case uploadAlreadyCompleted
  case uploadCancelled
  case uploadTimeout
  case uploadNotRunning

  public var errorDescription: String? {
    switch self {
      case .failedToUpload:
        String(localized: "Couldn't upload the file.")
      case .failedToSave:
        String(localized: "The uploaded file couldn't be saved locally.")
      case .invalidPhoto:
        String(localized: "The selected photo couldn't be prepared for upload.")
      case .invalidVideo:
        String(localized: "The selected video couldn't be prepared for upload.")
      case .invalidDocument:
        String(localized: "The selected file couldn't be prepared for upload.")
      case .invalidVoice:
        String(localized: "The selected voice message couldn't be prepared for upload.")
      case .invalidPhotoId, .invalidDocumentId, .invalidVideoId, .invalidVoiceId:
        String(localized: "The local file reference is invalid.")
      case .invalidVideoMetadata:
        String(localized: "The video metadata is invalid.")
      case .uploadAlreadyInProgress:
        String(localized: "This upload is already in progress.")
      case .uploadAlreadyCompleted:
        String(localized: "This upload already finished.")
      case .uploadCancelled:
        String(localized: "The upload was cancelled.")
      case .uploadTimeout:
        String(localized: "The upload timed out.")
      case .uploadNotRunning:
        String(localized: "The upload stopped before it finished.")
    }
  }

  public var privacySafeErrorCategory: String {
    switch self {
    case .failedToUpload: "file_upload:failed_to_upload"
    case .failedToSave: "file_upload:failed_to_save"
    case .invalidPhoto: "file_upload:invalid_photo"
    case .invalidVideo: "file_upload:invalid_video"
    case .invalidDocument: "file_upload:invalid_document"
    case .invalidVoice: "file_upload:invalid_voice"
    case .invalidPhotoId: "file_upload:invalid_photo_id"
    case .invalidDocumentId: "file_upload:invalid_document_id"
    case .invalidVideoId: "file_upload:invalid_video_id"
    case .invalidVoiceId: "file_upload:invalid_voice_id"
    case .invalidVideoMetadata: "file_upload:invalid_video_metadata"
    case .uploadAlreadyInProgress: "file_upload:already_in_progress"
    case .uploadAlreadyCompleted: "file_upload:already_completed"
    case .uploadCancelled: "file_upload:cancelled"
    case .uploadTimeout: "file_upload:timeout"
    case .uploadNotRunning: "file_upload:not_running"
    }
  }
}

private extension String {
  var nilIfEmpty: String? {
    let trimmed = trimmingCharacters(in: .whitespacesAndNewlines)
    return trimmed.isEmpty ? nil : trimmed
  }
}
