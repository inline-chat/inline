import Auth
import Combine
import Foundation
import GRDB
import InlineProtocol
import Logger
import Nuke
import RealtimeV2
import UniformTypeIdentifiers

#if os(iOS)
import UIKit
#else
import AppKit
#endif

enum FileDownloadValidationError: Error, LocalizedError, Equatable, Sendable {
  case invalidHTTPResponse
  case httpStatus(Int)
  case byteCountMismatch(expected: Int64, actual: Int64)
  case unexpectedContentType(String)

  var errorDescription: String? {
    switch self {
    case .invalidHTTPResponse:
      String(localized: "The server returned an invalid file response.")
    case let .httpStatus(status):
      String(localized: "The file download failed (HTTP \(status)).")
    case .byteCountMismatch:
      String(localized: "The downloaded file has an unexpected size. Please retry the download.")
    case .unexpectedContentType:
      String(localized: "The network returned a web page instead of the file. Check your connection and retry.")
    }
  }
}

enum DownloadedFileValidation {
  static func validateHTTPResponse(_ response: URLResponse?) throws {
    guard let response = response as? HTTPURLResponse else {
      throw FileDownloadValidationError.invalidHTTPResponse
    }
    guard (200 ... 299).contains(response.statusCode) else {
      throw FileDownloadValidationError.httpStatus(response.statusCode)
    }
  }

  static func validateDocumentFile(at url: URL, expectedByteCount: Int64) throws {
    guard expectedByteCount > 0 else { return }
    // Check the materialized file, not HTTP Content-Length: Foundation may
    // decode compressed bodies or assemble a resumed 206 response.
    let attributes = try FileManager.default.attributesOfItem(atPath: url.path)
    guard let byteCount = (attributes[.size] as? NSNumber)?.int64Value else {
      throw FileDownloadValidationError.byteCountMismatch(expected: expectedByteCount, actual: -1)
    }
    guard byteCount == expectedByteCount else {
      throw FileDownloadValidationError.byteCountMismatch(expected: expectedByteCount, actual: byteCount)
    }
  }

  /// A captive portal or an error page answers with a success status and HTML. Only a file that
  /// is itself a web page, judged by its name, may come back as one.
  static func validateContentType(_ response: URLResponse?, for file: URL) throws {
    guard let mimeType = response?.mimeType?.lowercased(), mimeType == "text/html", !mayBeHTML(file) else { return }
    throw FileDownloadValidationError.unexpectedContentType(mimeType)
  }

  static func mayBeHTML(_ file: URL) -> Bool {
    ["html", "htm", "xhtml", "shtml"].contains(file.pathExtension.lowercased())
  }

  /// Legacy metadata may describe a different object size. Return its mismatch
  /// for diagnostics while retaining a successfully materialized CDN object.
  static func validateCDNFile(at url: URL, expectedByteCount: Int64) throws -> FileDownloadValidationError? {
    do {
      try validateDocumentFile(at: url, expectedByteCount: expectedByteCount)
      return nil
    } catch let mismatch as FileDownloadValidationError {
      guard case .byteCountMismatch = mismatch else { throw mismatch }
      return mismatch
    }
  }
}

final class DownloadProgressThrottler: @unchecked Sendable {
  private let minimumInterval: TimeInterval
  private let lock = NSLock()
  private var lastEmission: [String: TimeInterval] = [:]

  init(maxUpdatesPerSecond: Double = 10) {
    minimumInterval = maxUpdatesPerSecond > 0 ? 1 / maxUpdatesPerSecond : .infinity
  }

  func shouldPublish(id: String, now: TimeInterval = ProcessInfo.processInfo.systemUptime) -> Bool {
    lock.lock()
    defer { lock.unlock() }

    if let last = lastEmission[id], now - last < minimumInterval {
      return false
    }
    lastEmission[id] = now
    return true
  }

  func remove(_ id: String) {
    lock.lock()
    lastEmission[id] = nil
    lock.unlock()
  }

  func removeAll() {
    lock.lock()
    lastEmission.removeAll(keepingCapacity: true)
    lock.unlock()
  }
}

// MARK: - Download Progress Model

public struct DownloadProgress: Equatable {
  public let id: String
  public let bytesReceived: Int64
  public let totalBytes: Int64
  public let progress: Double
  public let isComplete: Bool
  public let error: Error?

  public init(id: String, bytesReceived: Int64, totalBytes: Int64, error: Error? = nil) {
    self.init(
      id: id,
      bytesReceived: bytesReceived,
      totalBytes: totalBytes,
      isComplete: nil,
      error: error
    )
  }

  private init(
    id: String,
    bytesReceived: Int64,
    totalBytes: Int64,
    isComplete: Bool?,
    error: Error? = nil
  ) {
    let clampedTotalBytes = max(0, totalBytes)
    let clampedBytesReceived = if clampedTotalBytes > 0 {
      min(max(0, bytesReceived), clampedTotalBytes)
    } else {
      max(0, bytesReceived)
    }

    self.id = id
    self.bytesReceived = clampedBytesReceived
    self.totalBytes = clampedTotalBytes
    self.error = error
    self.isComplete = error == nil && (isComplete ?? (
      clampedTotalBytes > 0 && clampedBytesReceived >= clampedTotalBytes
    ))
    progress = if self.isComplete {
      1
    } else if clampedTotalBytes > 0 {
      Double(clampedBytesReceived) / Double(clampedTotalBytes)
    } else {
      0
    }
  }

  public static func completed(id: String, totalBytes: Int64) -> DownloadProgress {
    let clampedTotalBytes = max(0, totalBytes)
    return DownloadProgress(
      id: id,
      bytesReceived: clampedTotalBytes,
      totalBytes: clampedTotalBytes,
      isComplete: true
    )
  }

  static func transferring(id: String, bytesReceived: Int64, totalBytes: Int64) -> DownloadProgress {
    DownloadProgress(
      id: id,
      bytesReceived: bytesReceived,
      totalBytes: totalBytes,
      isComplete: false
    )
  }

  public static func failed(id: String, error: Error) -> DownloadProgress {
    DownloadProgress(id: id, bytesReceived: 0, totalBytes: 0, error: error)
  }

  public var isCancellation: Bool {
    guard let error else { return false }
    return FileDownloader.isCancellation(error)
  }

  // Implement Equatable manually since Error doesn't conform to Equatable
  public static func == (lhs: DownloadProgress, rhs: DownloadProgress) -> Bool {
    lhs.id == rhs.id &&
      lhs.bytesReceived == rhs.bytesReceived &&
      lhs.totalBytes == rhs.totalBytes &&
      lhs.isComplete == rhs.isComplete &&
      (lhs.error == nil) == (rhs.error == nil)
  }
}

// MARK: - File Downloader

@MainActor
public final class FileDownloader: NSObject, Sendable {
  public static let shared = FileDownloader()
  static let terminalStateRetentionLimit = 256
  static let inactivePublisherRetentionLimit = 256

  private struct FinalizationTask {
    let token: UUID
    let task: Task<Void, Never>
  }

  private struct DownloadCompletion {
    let token: UUID
    let handler: (Result<URL, Error>) -> Void
  }

  private var progressPublishers: [String: CurrentValueSubject<DownloadProgress, Never>] = [:]
  private var latestProgress: [String: DownloadProgress] = [:]
  private var activeTasks: [String: URLSessionDownloadTask] = [:]
  private var accountTokens: [UUID: AuthAccountMutationToken] = [:]
  private var downloadLocations: [UUID: FileMessageLocation] = [:]
  private var knownAccountIDs: Set<Int64> = []
  private var cacheMaintenanceDepth = 0
  private var transferGeneration: UInt64 = 0
  private var authorityObserver: NSObjectProtocol?
  private let nativeManager: NativeDownloadManager
  private let nativeCacheDirectories: [URL]
  private var cancellationTasks: [String: Task<Void, Never>] = [:]
  private var joinedCompletions: [UUID: [(UUID, Result<URL, Error>) -> Void]] = [:]
  private struct RequestCompletions {
    let token: UUID
    var handlers: [(Result<URL, Error>) -> Void]
  }
  private var requestCompletions: [String: RequestCompletions] = [:]
  // Keep canceled native work owned until it settles, including during logout.
  private var nativeTasks: [UUID: Task<Void, Never>] = [:]
  private var activeDownloadTokens: [String: UUID] = [:] {
    didSet {
      #if os(iOS)
      backgroundTime?.setActive(!activeDownloadTokens.isEmpty)
      #endif
    }
  }
  #if os(iOS)
  /// Background time while downloads run; only the app's shared owner holds it.
  private var backgroundTime: BackgroundDownloadTime?
  #endif
  private var finalizationTasks: [String: FinalizationTask] = [:]
  private var session: URLSession!
  /// Where each CDN task's file goes, readable from the URLSession delegate queue.
  nonisolated let cdnPlacements = CDNPlacements()
  /// Test hook for stubbing HTTP; nil uses the system protocols.
  private let urlProtocolClasses: [AnyClass]?
  /// Per transfer: fetches a fresher link after the stored one expired or was rejected.
  private var linkRefreshes: [UUID: CDNLinkRefresh] = [:]
  private var refreshedLinkTokens: Set<UUID> = []
  private let auth: AuthHandle
  private let log = Log.scoped("FileDownloader")
  private let progressThrottler = DownloadProgressThrottler()
  private var terminalStateKeys = BoundedTerminalStateKeys(limit: terminalStateRetentionLimit)
  private var inactivePublisherKeys = BoundedTerminalStateKeys(limit: inactivePublisherRetentionLimit)
  private var sessionResetTask: Task<Void, Never>?

  override private convenience init() {
    self.init(auth: Auth.shared.handle)
    #if os(iOS)
    backgroundTime = BackgroundDownloadTime()
    #endif
  }

  /// Folders where native downloads keep resumable partials: swept at launch, cleared with
  /// the cache, and purged on logout and message deletion.
  static var nativeTransferDirectories: [URL] {
    [FileHelpers.getLocalCacheDirectory(for: .documents, createIfNeeded: false),
     FileHelpers.getLocalCacheDirectory(for: .videos, createIfNeeded: false),
     FileHelpers.getLocalCacheDirectory(for: .voices, createIfNeeded: false),
     FileHelpers.getLocalCacheDirectory(for: .photos, createIfNeeded: false)]
  }

  init(auth: AuthHandle, nativeManager: NativeDownloadManager = .shared,
       nativeCacheDirectories: [URL] = FileDownloader.nativeTransferDirectories,
       urlProtocolClasses: [AnyClass]? = nil) {
    self.auth = auth
    self.urlProtocolClasses = urlProtocolClasses
    self.nativeManager = nativeManager
    self.nativeCacheDirectories = nativeCacheDirectories
    if let id = auth.userId() { knownAccountIDs.insert(id) }
    super.init()
    makeSession()
    authorityObserver = auth.observeAccountAuthorityWillChange { [weak self] retirement in
      guard let self else { return }
      self.knownAccountIDs.insert(retirement.previousAccount.userID)
      // Auth closes admission synchronously, then awaits this receipt before
      // replacing credentials. The reset owns a separate drain task.
      retirement.requireRetirement(Task {
        await self.resetSession(accountID: retirement.previousAccount.userID)
        return true
      })
    }
  }

  isolated deinit {
    if let authorityObserver { NotificationCenter.default.removeObserver(authorityObserver) }
  }

  public func prepareForLaunch() async {
    for directory in nativeCacheDirectories { await nativeManager.sweep(directory: directory) }
  }


  private func raiseNativePriority(_ priority: NativeDownloadPriority, message: Message?, accountID: Int64) {
    guard priority > .visible, let message, message.messageId > 0 else { return }
    let location = Self.location(for: message)
    let manager = nativeManager
    Task { await manager.raisePriority(accountID: accountID, message: location, to: priority) }
  }

  public func beginCacheMaintenance() async {
    cacheMaintenanceDepth += 1
    await resetSession()
    for directory in nativeCacheDirectories { await nativeManager.clearIdleCache(directory: directory) }
  }

  public func endCacheMaintenance() {
    cacheMaintenanceDepth = max(0, cacheMaintenanceDepth - 1)
  }

  private func makeSession() {
    let config = URLSessionConfiguration.default
    if let urlProtocolClasses { config.protocolClasses = urlProtocolClasses }
    session = URLSession(configuration: config, delegate: self, delegateQueue: nil)
  }

  // MARK: - Public API

  /// Get a publisher for tracking download progress of a document
  public func documentProgressPublisher(documentId: Int64) -> AnyPublisher<DownloadProgress, Never> {
    progressPublisher(for: "doc_\(documentId)")
  }

  public func currentDocumentProgress(documentId: Int64) -> DownloadProgress? {
    currentProgress(for: "doc_\(documentId)")
  }

  /// Get a publisher for tracking download progress of a video
  public func videoProgressPublisher(videoId: Int64) -> AnyPublisher<DownloadProgress, Never> {
    progressPublisher(for: "video_\(videoId)")
  }

  public func currentVideoProgress(videoId: Int64) -> DownloadProgress? {
    currentProgress(for: "video_\(videoId)")
  }

  /// Get a publisher for tracking download progress of a photo
  public func photoProgressPublisher(photoId: Int64) -> AnyPublisher<DownloadProgress, Never> {
    progressPublisher(for: "photo_\(photoId)")
  }

  /// Get a publisher for tracking download progress of a voice message.
  public func voiceProgressPublisher(voiceId: Int64) -> AnyPublisher<DownloadProgress, Never> {
    progressPublisher(for: "voice_\(voiceId)")
  }

  public func currentVoiceProgress(voiceId: Int64) -> DownloadProgress? {
    currentProgress(for: "voice_\(voiceId)")
  }

  /// `priority` orders native downloads competing for transfer slots: pass `.userInitiated`
  /// for a tap; automatic downloads keep the default. Joining a running download raises it.
  public func downloadDocument(
    document: DocumentInfo,
    for message: Message? = nil,
    priority: NativeDownloadPriority = .visible,
    completion: @escaping (Result<URL, Error>) -> Void
  ) {
    let accountToken: AuthAccountMutationToken
    do {
      accountToken = try auth.beginAccountMutation()
    } catch {
      completion(.failure(URLError(.cancelled)))
      return
    }
    let url = document.document.cdnUrl.flatMap(URL.init(string:))
    let refreshLink = message.map { message in
      let documentID = document.document.documentId
      return Self.linkRefresh(peer: message.peerId, messageId: message.messageId) { db in
        try Document.filter(Document.Columns.documentId == documentID).fetchOne(db)?.cdnUrl
      }
    }
    let nativeDownload: NativeDownloadOperation?
    do {
      if let message {
        let source = try NativeMessageFileDownload(auth: auth)
        nativeDownload = { destination, progress in
          try await source.download(
            media: .document(document.document.documentId), message: message, to: destination,
            fallback: url.map { CDNLink($0, refresh: refreshLink) },
            priority: priority, progress: progress
          )
        }
      } else {
        nativeDownload = nil
      }
    } catch {
      completion(.failure(error))
      return
    }
    guard url != nil || nativeDownload != nil else {
      let error = NSError(
        domain: "FileDownloader",
        code: 404,
        userInfo: [NSLocalizedDescriptionKey: "No remote URL found"]
      )
      log.warning("No remote URL found for document \(document.id)")
      completion(.failure(error))
      return
    }

    let downloadId = "doc_\(document.id)"
    if joinRequest(id: downloadId, completion: completion) {
      raiseNativePriority(priority, message: message, accountID: accountToken.userID)
      return
    }
    let requestToken = registerRequest(id: downloadId, completion: completion)
    let completion: (Result<URL, Error>) -> Void = { [weak self] result in
      self?.finishRequest(id: downloadId, token: requestToken, result: result)
    }
    let localPath = document.document.newDownloadCacheName()
    let localUrl = FileCache.getUrl(for: .documents, localPath: localPath)
    log.debug("Starting document download \(document.id) transport=\(nativeDownload == nil ? "cdn" : "native")")

    downloadFile(
      id: downloadId,
      url: url,
      localUrl: localUrl,
      expectedBytes: Int64(document.document.size ?? 0),
      accountToken: accountToken,
      messageLocation: message.map(Self.location(for:)),
      nativeDownload: nativeDownload,
      refreshLink: refreshLink,
      completion: { [weak self] token, result in
        guard let self else { return }

        switch result {
          case let .success(fileUrl):
            self.finalizeDocumentDownload(id: downloadId, token: token, fileURL: fileUrl, persist: {
              try await FileCache.shared.saveDocumentDownload(
                  document: document,
                  localPath: localPath,
                  message: message, auth: self.auth, accountToken: accountToken
              )
            }, completion: completion)

          case let .failure(error):
            if !Self.isCancellation(error) {
              log.error("Document download failed", error: error)
            }
            completion(.failure(error))
        }
      }
    )
  }

  /// Download a video file
  public func downloadVideo(
    video: VideoInfo,
    for message: Message,
    priority: NativeDownloadPriority = .visible,
    completion: @escaping (Result<URL, Error>) -> Void
  ) {
    let accountToken: AuthAccountMutationToken
    do {
      accountToken = try auth.beginAccountMutation()
    } catch {
      completion(.failure(URLError(.cancelled)))
      return
    }
    let url = video.video.cdnUrl.flatMap(URL.init(string:))
    let refreshLink: CDNLinkRefresh = {
      let videoID = video.video.videoId
      return Self.linkRefresh(peer: message.peerId, messageId: message.messageId) { db in
        try Video.filter(Video.Columns.videoId == videoID).fetchOne(db)?.cdnUrl
      }
    }()
    let nativeDownload: NativeDownloadOperation?
    do {
      let source = try NativeMessageFileDownload(auth: auth)
      nativeDownload = { destination, progress in
        try await source.download(
          media: .video(video.video.videoId), message: message, to: destination,
          fallback: url.map { CDNLink($0, refresh: refreshLink) },
          priority: priority, progress: progress
        )
      }
    } catch {
      completion(.failure(error))
      return
    }
    guard url != nil || nativeDownload != nil else {
      let error = NSError(
        domain: "FileDownloader",
        code: 404,
        userInfo: [NSLocalizedDescriptionKey: "No remote URL found"]
      )
      log.warning("No remote URL found for video \(video.id)")
      completion(.failure(error))
      return
    }

    let downloadId = "video_\(video.id)"
    if joinRequest(id: downloadId, completion: completion) {
      raiseNativePriority(priority, message: message, accountID: accountToken.userID)
      return
    }
    let requestToken = registerRequest(id: downloadId, completion: completion)
    let completion: (Result<URL, Error>) -> Void = { [weak self] result in
      self?.finishRequest(id: downloadId, token: requestToken, result: result)
    }
    let fileExtension = "mp4"
    let localPath = "\(UUID().uuidString).\(fileExtension)"
    let localUrl = FileCache.getUrl(for: .videos, localPath: localPath)

    downloadFile(
      id: downloadId,
      url: url,
      localUrl: localUrl,
      expectedBytes: Int64(video.video.size ?? 0),
      accountToken: accountToken,
      messageLocation: Self.location(for: message),
      nativeDownload: nativeDownload,
      refreshLink: refreshLink,
      completion: { [weak self] token, result in
        guard let self else { return }

        switch result {
          case let .success(fileUrl):
            // Notify FileCache to update database
            self.startFinalization(id: downloadId, token: token) { [weak self] in
              guard let self else { return }
              do {
                try Task.checkCancellation()
                try self.ensureActiveDownload(id: downloadId, token: token)
                try await FileCache.shared.saveVideoDownload(
                  video: video, localPath: localPath, message: message, auth: self.auth, accountToken: accountToken
                )
                guard self.isActiveDownload(id: downloadId, token: token) else {
                  completion(.failure(URLError(.cancelled)))
                  return
                }
                self.succeedDownload(id: downloadId, token: token)
                completion(.success(fileUrl))
              } catch {
                try? FileManager.default.removeItem(at: fileUrl)
                if self.isActiveDownload(id: downloadId, token: token), !Self.isCancellation(error) {
                  self.log.error("Error saving video download", error: error)
                }
                self.failDownload(id: downloadId, token: token, error: error)
                completion(.failure(error))
              }
            }

          case let .failure(error):
            if !Self.isCancellation(error) {
              log.error("Video download failed", error: error)
            }
            completion(.failure(error))
        }
      }
    )
  }

  public func downloadVoice(
    message: Message,
    priority: NativeDownloadPriority = .visible,
    completion: @escaping (Result<URL, Error>) -> Void
  ) {
    let accountToken: AuthAccountMutationToken
    do {
      accountToken = try auth.beginAccountMutation()
    } catch {
      completion(.failure(URLError(.cancelled)))
      return
    }
    guard let voice = message.voiceContent else {
      completion(.failure(FileCacheError.failedToSave))
      return
    }

    let url = voice.cdnURL.isEmpty ? nil : URL(string: voice.cdnURL)
    let refreshLink: CDNLinkRefresh = {
      let messageID = message.messageId
      let chatID = message.chatId
      return Self.linkRefresh(peer: message.peerId, messageId: messageID) { db in
        try Message.fetchOne(db, key: ["messageId": messageID, "chatId": chatID])?.voiceContent?.cdnURL
      }
    }()
    let nativeDownload: NativeDownloadOperation?
    do {
      let source = try NativeMessageFileDownload(auth: auth)
      let voiceID = voice.voiceID
      nativeDownload = { destination, progress in
        try await source.download(
          media: .voice(voiceID), message: message, to: destination,
          fallback: url.map { CDNLink($0, refresh: refreshLink) }, priority: priority, progress: progress
        )
      }
    } catch {
      completion(.failure(error))
      return
    }
    guard url != nil || nativeDownload != nil else {
      let error = NSError(
        domain: "FileDownloader",
        code: 404,
        userInfo: [NSLocalizedDescriptionKey: "No remote URL found"]
      )
      log.warning("No remote URL found for voice \(voice.voiceID)")
      completion(.failure(error))
      return
    }

    let downloadId = "voice_\(voice.voiceID)"
    if joinRequest(id: downloadId, completion: completion) {
      raiseNativePriority(priority, message: message, accountID: accountToken.userID)
      return
    }
    guard let fileExtension = Self.voiceFileExtension(mimeType: voice.mimeType) else {
      let error = NSError(
        domain: "FileDownloader",
        code: 415,
        userInfo: [NSLocalizedDescriptionKey: "Unsupported voice MIME type"]
      )
      log.warning("Unsupported voice MIME type \(voice.mimeType) for voice \(voice.voiceID)")
      completion(.failure(error))
      return
    }

    let requestToken = registerRequest(id: downloadId, completion: completion)
    let completion: (Result<URL, Error>) -> Void = { [weak self] result in
      self?.finishRequest(id: downloadId, token: requestToken, result: result)
    }
    let localPath = "\(UUID().uuidString).\(fileExtension)"
    let localUrl = FileCache.getUrl(for: .voices, localPath: localPath)

    downloadFile(
      id: downloadId,
      url: url,
      localUrl: localUrl,
      expectedBytes: voice.size,
      accountToken: accountToken,
      messageLocation: Self.location(for: message),
      nativeDownload: nativeDownload,
      refreshLink: refreshLink,
      completion: { [weak self] token, result in
        guard let self else { return }

        switch result {
        case let .success(fileURL):
          self.startFinalization(id: downloadId, token: token) { [weak self] in
            guard let self else { return }
            do {
              try Task.checkCancellation()
              try self.ensureActiveDownload(id: downloadId, token: token)
              try await FileCache.shared.saveVoiceDownload(
                message: message, localPath: localPath, auth: self.auth, accountToken: accountToken
              )
              guard self.isActiveDownload(id: downloadId, token: token) else {
                completion(.failure(URLError(.cancelled)))
                return
              }
              self.succeedDownload(id: downloadId, token: token)
              completion(.success(fileURL))
            } catch {
              try? FileManager.default.removeItem(at: fileURL)
              if self.isActiveDownload(id: downloadId, token: token), !Self.isCancellation(error) {
                self.log.error("Error saving voice download", error: error)
              }
              self.failDownload(id: downloadId, token: token, error: error)
              completion(.failure(error))
            }
          }

        case let .failure(error):
          if !Self.isCancellation(error) {
            self.log.error("Voice download failed", error: error)
          }
          completion(.failure(error))
        }
      }
    )
  }

  // MARK: - Playing while downloading

  /// Plays `video` while it downloads natively, from the same bytes the chat keeps, or nil when
  /// signed out (stream the CDN link then). A download the stream started stops when the stream
  /// closes before it finishes, keeping its bytes; one already running when it opened keeps going.
  public func videoStream(
    video: VideoInfo, for message: Message, priority: NativeDownloadPriority = .userInitiated
  ) -> NativeVideoStream? {
    mediaStream(id: "video_\(video.id)", for: message, in: .videos, contentType: .mpeg4Movie) { completion in
      downloadVideo(video: video, for: message, priority: priority, completion: completion)
    }
  }

  /// Plays an audio file sent as a document while it downloads, like `videoStream`. Nil when
  /// signed out or when the document is not audio the app plays.
  public func audioStream(
    document: DocumentInfo, for message: Message, priority: NativeDownloadPriority = .userInitiated
  ) -> NativeVideoStream? {
    guard let contentType = AudioDocumentSupport.contentType(document: document) else { return nil }
    return mediaStream(id: "doc_\(document.id)", for: message, in: .documents, contentType: contentType) { completion in
      downloadDocument(document: document, for: message, priority: priority, completion: completion)
    }
  }

  private func mediaStream(
    id: String, for message: Message, in folder: FileLocalCacheDirectory, contentType: UTType,
    download: (@escaping (Result<URL, Error>) -> Void) -> Void
  ) -> NativeVideoStream? {
    guard let accountToken = try? auth.beginAccountMutation() else { return nil }
    let target = NativeDownloadManager.StreamTarget(
      accountID: accountToken.userID, message: Self.location(for: message),
      directory: FileCache.getUrl(for: folder, localPath: "stream").deletingLastPathComponent()
    )
    streamCounts[id, default: 0] += 1
    streamCompletions[id, default: 0] += 1
    let stream = NativeVideoStream(target: target, manager: nativeManager, contentType: contentType, onClose: { [weak self] in
      Task { @MainActor in self?.streamClosed(id) }
    })
    download { [weak self, weak stream] result in
      self?.streamCompleted(id)
      stream?.finish(result)
    }
    return stream
  }

  /// Open streams per download, and their completions still waiting on it.
  private var streamCounts: [String: Int] = [:]
  private var streamCompletions: [String: Int] = [:]

  private func streamCompleted(_ id: String) {
    let remaining = (streamCompletions[id] ?? 1) - 1
    streamCompletions[id] = remaining > 0 ? remaining : nil
  }

  /// When a file's last stream closes, its download stops if only streams were waiting on it
  /// (it keeps its bytes); a chat or a tap that joined it keeps it going, as does a stream
  /// reopened in the meantime.
  private func streamClosed(_ id: String) {
    let remaining = (streamCounts[id] ?? 1) - 1
    streamCounts[id] = remaining > 0 ? remaining : nil
    guard remaining <= 0, let waiting = requestCompletions[id]?.handlers.count,
          waiting <= streamCompletions[id] ?? 0
    else { return }
    cancelDownload(id: id)
  }

  /// How much of a video's start is kept ready: a few seconds at the bitrates the apps send.
  static let preloadByteCount: UInt64 = 2 * 1_024 * 1_024
  private static let maximumPreloads = 3

  /// Videos whose start was fetched, is being fetched, or cannot be fetched, since launch.
  private var preloadedVideos: Set<Int64> = []
  private var preloadTasks: [Int64: (run: UInt64, task: Task<Void, Never>)] = [:]
  private var preloadRuns: UInt64 = 0

  /// Fetches the start of a video too large to download on its own, so it begins at once when it
  /// is opened. Needs no progress and reports no failure: opening the video fetches whatever is
  /// missing. At most a few run at a time; a video skipped now is asked for when next shown.
  /// None run in Low Power Mode, which stops chat videos playing by themselves too.
  public func preloadVideoStart(_ video: VideoInfo, for message: Message) {
    let id = video.id
    guard message.messageId > 0, video.video.videoId > 0, video.video.localPath == nil,
          !preloadedVideos.contains(id), preloadTasks.count < Self.maximumPreloads, cacheMaintenanceDepth == 0,
          sessionResetTask == nil, !ProcessInfo.processInfo.isLowPowerModeEnabled,
          !isVideoDownloadActive(videoId: id), let source = try? NativeMessageFileDownload(auth: auth)
    else { return }
    preloadedVideos.insert(id)
    knownAccountIDs.insert(source.accountToken.userID)
    let destination = FileCache.getUrl(for: .videos, localPath: "preload-\(UUID().uuidString).mp4")
    let manager = nativeManager
    preloadRuns &+= 1
    let run = preloadRuns
    let task = Task { [weak self] in
      var failure: (any Error)?
      do {
        try await source.downloadStart(
          media: .video(video.video.videoId), message: message, to: destination,
          byteCount: Self.preloadByteCount, manager: manager
        )
      } catch {
        failure = error
      }
      // A cancelled run that ends late leaves a newer preload of the same video alone.
      guard let self, preloadTasks[id]?.run == run else { return }
      preloadTasks[id] = nil
      // Only a failure that may pass is tried again; a file this path cannot serve is not asked
      // for each time its row is shown.
      if let failure, Self.preloadMayRetry(after: failure) {
        preloadedVideos.remove(id)
      }
    }
    preloadTasks[id] = (run, task)
  }

  /// A cancellation, a network failure or a server error such as a 503 during a deploy.
  nonisolated static func preloadMayRetry(after error: any Error) -> Bool {
    if error is CancellationError || NativeFileDownloader.isRetryableTransportFailure(error) { return true }
    if case let .rpcError(_, _, code) = error as? RealtimeDirectRpcError { return (500 ... 599).contains(code) }
    return false
  }

  /// Returns the cancelled tasks, which still hold their files until they end.
  private func cancelPreloads() -> [Task<Void, Never>] {
    let tasks = preloadTasks.values.map(\.task)
    tasks.forEach { $0.cancel() }
    preloadTasks.removeAll()
    preloadedVideos.removeAll()
    return tasks
  }

  /// Cancel a download by document ID
  public func cancelDocumentDownload(documentId: Int64) {
    cancelDownload(id: "doc_\(documentId)")
  }

  /// Cancel a download by video ID
  public func cancelVideoDownload(videoId: Int64) {
    cancelDownload(id: "video_\(videoId)")
  }

  /// Cancel a download by photo ID
  public func cancelPhotoDownload(photoId: Int64) {
    cancelDownload(id: "photo_\(photoId)")
  }

  /// Cancel a download by voice ID
  public func cancelVoiceDownload(voiceId: Int64) {
    cancelDownload(id: "voice_\(voiceId)")
  }

  public func isDownloadActive(for id: String) -> Bool {
    activeDownloadTokens[id] != nil
  }

  public func isDocumentDownloadActive(documentId: Int64) -> Bool {
    isDownloadActive(for: "doc_\(documentId)")
  }

  public func isVideoDownloadActive(videoId: Int64) -> Bool {
    isDownloadActive(for: "video_\(videoId)")
  }

  public func isPhotoDownloadActive(photoId: Int64) -> Bool {
    isDownloadActive(for: "photo_\(photoId)")
  }

  public func isVoiceDownloadActive(voiceId: Int64) -> Bool {
    isDownloadActive(for: "voice_\(voiceId)")
  }

  /// Ends the current account's transfer session without removing downloaded files.
  public func resetSession(accountID: Int64? = nil) async {
    if let accountID { knownAccountIDs.insert(accountID) }
    if let sessionResetTask {
      await sessionResetTask.value
      if let accountID {
        knownAccountIDs.remove(accountID)
        await nativeManager.stopAll(accountID: accountID, cacheDirectories: nativeCacheDirectories)
      }
      return
    }

    transferGeneration &+= 1
    let preloads = cancelPreloads()
    let cancellation = URLError(.cancelled)
    let completions = Array(downloadCompletions.values)
    let finalizations = finalizationTasks.values.map(\.task)
    let nativeTransfers = Array(nativeTasks.values)
    let cancellations = Array(cancellationTasks.values)
    let joined = joinedCompletions
    let accountIDs = knownAccountIDs.union(accountTokens.values.map(\.userID))
    let manager = nativeManager
    let directories = nativeCacheDirectories
    let reset = Task {
      for task in cancellations { await task.value }
      for task in nativeTransfers {
        await task.value
      }
      for task in finalizations {
        await task.value
      }
      for task in preloads {
        await task.value
      }
      for id in accountIDs { await manager.stopAll(accountID: id, cacheDirectories: directories) }
    }
    // Publisher completion and request completion handlers are externally
    // observable and may synchronously reenter. Publish the admission barrier first.
    sessionResetTask = reset

    for task in activeTasks.values {
      task.cancel()
    }
    for task in nativeTransfers {
      task.cancel()
    }
    activeTasks.removeAll()
    activeDownloadTokens.removeAll()
    accountTokens.removeAll()
    downloadLocations.removeAll()
    knownAccountIDs.removeAll()
    cdnSources.removeAll()
    downloadCompletions.removeAll()
    joinedCompletions.removeAll()
    for task in finalizations {
      task.cancel()
    }
    finalizationTasks.removeAll()

    for id in Array(progressPublishers.keys) {
      finishProgressPublisher(id: id)
    }
    progressPublishers.removeAll()
    latestProgress.removeAll()
    terminalStateKeys.removeAll()
    inactivePublisherKeys.removeAll()
    progressThrottler.removeAll()

    let oldSession = session
    makeSession()
    oldSession?.invalidateAndCancel()

    for completion in completions {
      completion.handler(.failure(cancellation))
    }
    for (token, handlers) in joined {
      for handler in handlers { handler(token, .failure(cancellation)) }
    }
    // Queued restarts and finalizing requests also receive exactly one terminal
    // cancellation even if their old transport callback can no longer deliver.
    let requests = requestCompletions
    requestCompletions.removeAll()
    for request in requests.values {
      for handler in request.handlers { handler(.failure(cancellation)) }
    }

    await reset.value
    sessionResetTask = nil
  }

  /// Called only after the deletion transaction commits, with its captured account.
  public func discardMessageDownloads(accountToken: AuthAccountMutationToken, chatID: Int64,
                                      messageIDs: [Int64]) async {
    guard (try? auth.validateAccountMutation(accountToken)) != nil else { return }
    let ids = Set(messageIDs.filter { $0 > 0 })
    guard !ids.isEmpty else { return }
    let affected = activeDownloadTokens.filter { _, token in
      accountTokens[token]?.userID == accountToken.userID &&
        downloadLocations[token].map { $0.chatID == chatID && ids.contains($0.messageID) } == true
    }
    let transfers = affected.values.compactMap { nativeTasks[$0] }
    let publications = affected.keys.compactMap { finalizationTasks[$0]?.task }
    for id in affected.keys { cancelDownload(id: id, includingFinalization: true) }
    for task in transfers { await task.value }
    for task in publications { await task.value }
    // One pass over the cache folders for the whole deletion, not one per message.
    let locations = ids.map { messageID in FileMessageLocation.with { $0.chatID = chatID; $0.messageID = messageID } }
    await nativeManager.discard(messages: locations, accountID: accountToken.userID,
                                cacheDirectories: nativeCacheDirectories)
  }

  private static func voiceFileExtension(mimeType: String) -> String? {
    switch mimeType.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
      case "audio/mp4", "audio/x-m4a":
        return "m4a"
      case "audio/ogg":
        return "ogg"
      default:
        return nil
    }
  }

  // MARK: - Private Methods

  private func progressPublisher(for id: String) -> AnyPublisher<DownloadProgress, Never> {
    if sessionResetTask != nil || cacheMaintenanceDepth > 0 {
      return Just(.failed(id: id, error: URLError(.cancelled))).eraseToAnyPublisher()
    }

    if let latest = latestProgress[id], latest.isComplete || latest.error != nil {
      return Just(latest).eraseToAnyPublisher()
    }

    let publisher: CurrentValueSubject<DownloadProgress, Never>
    if let existing = progressPublishers[id] {
      publisher = existing
      if !isDownloadActive(for: id) {
        retainInactivePublisher(id: id)
      }
    } else {
      // Views intentionally subscribe before a transfer begins. Keep that subject
      // connected when the transfer starts, and bound inactive subjects with the LRU.
      let initialProgress = latestProgress[id] ?? DownloadProgress(id: id, bytesReceived: 0, totalBytes: 0)
      publisher = CurrentValueSubject<DownloadProgress, Never>(initialProgress)
      progressPublishers[id] = publisher
      retainInactivePublisher(id: id)
      log.debug("Created new progress publisher for \(id)")
    }

    return publisher.eraseToAnyPublisher()
  }

  private func retainInactivePublisher(id: String) {
    let evicted = inactivePublisherKeys.record(id)
    for evictedID in evicted {
      guard !isDownloadActive(for: evictedID) else { continue }
      finishProgressPublisher(id: evictedID)
    }
  }

  private func finishProgressPublisher(id: String) {
    let publisher = progressPublishers.removeValue(forKey: id)
    inactivePublisherKeys.remove(id)
    publisher?.send(completion: .finished)
  }

  private func currentProgress(for id: String) -> DownloadProgress? {
    latestProgress[id] ?? progressPublishers[id]?.value
  }

  private func publishProgress(_ progress: DownloadProgress) {
    inactivePublisherKeys.remove(progress.id)
    latestProgress[progress.id] = progress

    if let publisher = progressPublishers[progress.id] {
      publisher.send(progress)
    } else if !progress.isComplete, progress.error == nil {
      progressPublishers[progress.id] = CurrentValueSubject<DownloadProgress, Never>(progress)
    }

    if progress.isComplete || progress.error != nil {
      finishProgressPublisher(id: progress.id)
      let evicted = terminalStateKeys.record(progress.id)
      for evictedID in evicted {
        latestProgress.removeValue(forKey: evictedID)
        finishProgressPublisher(id: evictedID)
      }
      progressThrottler.remove(progress.id)
    }
  }

  private func joinRequest(id: String, completion: @escaping (Result<URL, Error>) -> Void) -> Bool {
    guard var request = requestCompletions[id] else { return false }
    request.handlers.append(completion)
    requestCompletions[id] = request
    return true
  }

  private func registerRequest(id: String, completion: @escaping (Result<URL, Error>) -> Void) -> UUID {
    let token = UUID()
    requestCompletions[id] = RequestCompletions(token: token, handlers: [completion])
    return token
  }

  private func finishRequest(id: String, token: UUID, result: Result<URL, Error>) {
    guard requestCompletions[id]?.token == token else { return }
    let handlers = requestCompletions.removeValue(forKey: id)?.handlers ?? []
    if downloadCompletions[id] == nil, let transferToken = activeDownloadTokens[id] {
      activeDownloadTokens[id] = nil
      if finalizationTasks[id]?.token == transferToken { finalizationTasks[id] = nil }
      accountTokens[transferToken] = nil
      downloadLocations[transferToken] = nil
    }
    for handler in handlers { handler(result) }
  }

  private static func location(for message: Message) -> FileMessageLocation {
    .with { $0.chatID = message.chatId; $0.messageID = message.messageId }
  }

  private func cancelDownload(id: String, includingFinalization: Bool = false) {
    // Once publication has begun its single cache commit decides the result.
    guard includingFinalization || finalizationTasks[id] == nil,
          let token = activeDownloadTokens[id] else { return }
    if includingFinalization { finalizationTasks[id]?.task.cancel() }
    let native = nativeTasks[token]
    let cdn = activeTasks.removeValue(forKey: id)
    let callbacks = downloadCompletions.removeValue(forKey: id)
    cdnSources.removeValue(forKey: token)?.record(.canceled, downloadID: id)
    let joined = joinedCompletions.removeValue(forKey: token) ?? []
    activeDownloadTokens[id] = nil
    accountTokens[token] = nil
    downloadLocations[token] = nil
    releaseLinkRefresh(token)
    native?.cancel()
    // Install the barrier before notifying observers: a start triggered by the
    // cancellation completion must wait for native I/O to relinquish ownership.
    cdn?.cancel()
    let barrier = Task { [weak self] in
      await native?.value
      self?.cancellationTasks[id] = nil
    }
    cancellationTasks[id] = barrier
    clearRetainedProgress(id: id)
    callbacks?.handler(.failure(URLError(.cancelled)))
    for callback in joined { callback(token, .failure(URLError(.cancelled))) }
    if includingFinalization, let request = requestCompletions[id] {
      finishRequest(id: id, token: request.token, result: .failure(URLError(.cancelled)))
    }
  }

  /// Downloads natively into the given destination. It may finish through the CDN range
  /// fallback itself, which the outcome reports.
  typealias NativeDownloadOperation = @Sendable (
    URL, @escaping @Sendable (Int64, Int64) -> Void
  ) async throws -> NativeDownloadOutcome

  /// Refreshes the parent message and returns a link newer than `stale`, or nil.
  typealias CDNLinkRefresh = @Sendable (_ stale: URL) async -> URL?

  /// Builds a refresh that re-fetches the owning message, then reads the media's link again.
  /// A fetch that did not run, because one ran within the last minute, may still have stored a
  /// newer link than the stale one: the link is read either way, and used if it has not expired.
  nonisolated static func linkRefresh(
    peer: Peer,
    messageId: Int64,
    refresher: MediaLinkRefresher = .shared,
    database: AppDatabase = .shared,
    readLink: @escaping @Sendable (Database) throws -> String?
  ) -> CDNLinkRefresh {
    { stale in
      let refreshed = await refresher.refresh(peer: peer, messageId: messageId)
      guard let link = try? await database.dbWriter.read(readLink),
            let url = URL(string: link), url != stale,
            refreshed || !MediaLinkExpiry.isExpired(url)
      else { return nil }
      return url
    }
  }

  func downloadFile(
    id: String,
    url: URL?,
    localUrl: URL,
    expectedBytes: Int64 = 0,
    accountToken: AuthAccountMutationToken? = nil,
    messageLocation: FileMessageLocation? = nil,
    nativeDownload: NativeDownloadOperation? = nil,
    refreshLink: CDNLinkRefresh? = nil,
    completion: @escaping (UUID, Result<URL, Error>) -> Void
  ) {
    let token = UUID()
    guard sessionResetTask == nil, cacheMaintenanceDepth == 0 else {
      completion(token, .failure(URLError(.cancelled)))
      return
    }
    if let barrier = cancellationTasks[id] {
      let generation = transferGeneration
      Task { [weak self] in
        await barrier.value
        guard let self else { return }
        guard self.transferGeneration == generation else {
          completion(token, .failure(URLError(.cancelled)))
          return
        }
        if let accountToken, (try? self.auth.validateAccountMutation(accountToken)) == nil {
          completion(token, .failure(URLError(.cancelled)))
          return
        }
        self.downloadFile(id: id, url: url, localUrl: localUrl, expectedBytes: expectedBytes,
                          accountToken: accountToken, messageLocation: messageLocation,
                          nativeDownload: nativeDownload, refreshLink: refreshLink, completion: completion)
      }
      return
    }
    if let activeToken = activeDownloadTokens[id] {
      joinedCompletions[activeToken, default: []].append(completion)
      return
    }
    prepareForActiveDownload(id: id)
    activeDownloadTokens[id] = token
    accountTokens[token] = accountToken
    downloadLocations[token] = messageLocation
    linkRefreshes[token] = refreshLink
    if let accountToken { knownAccountIDs.insert(accountToken.userID) }
    downloadCompletions[id] = DownloadCompletion(token: token) { result in completion(token, result) }
    if let nativeDownload {
      startNativeDownload(id: id, token: token, url: url, localUrl: localUrl,
                          expectedBytes: expectedBytes, operation: nativeDownload)
    } else if let url {
      startCDNDownload(id: id, token: token, url: url, localUrl: localUrl, expectedBytes: expectedBytes)
    } else {
      finishTransfer(id: id, token: token, result: .failure(URLError(.badURL)))
    }
    // Ownership is installed before an observer can synchronously cancel.
    if activeDownloadTokens[id] == token {
      publishProgress(.transferring(id: id, bytesReceived: 0, totalBytes: expectedBytes))
    }
  }

  private func startCDNDownload(
    id: String, token: UUID, url: URL, localUrl: URL, expectedBytes: Int64, afterFallback: Bool = false
  ) {
    guard isActiveDownload(id: id, token: token) else {
      finishTransfer(id: id, token: token, result: .failure(URLError(.cancelled)))
      return
    }
    cdnSources[token] = CDNSource(
      localURL: localUrl, expectedBytes: expectedBytes, startedAt: Date(), afterFallback: afterFallback
    )
    // An expired link cannot succeed; fetch a fresher one before spending a request on it.
    if MediaLinkExpiry.isExpired(url), let refresh = takeLinkRefresh(token) {
      Task { [weak self] in
        let fresh = await refresh(url)
        self?.launchCDNTask(id: id, token: token, url: fresh ?? url, localUrl: localUrl, expectedBytes: expectedBytes)
      }
      return
    }
    launchCDNTask(id: id, token: token, url: url, localUrl: localUrl, expectedBytes: expectedBytes)
  }

  private func launchCDNTask(id: String, token: UUID, url: URL, localUrl: URL, expectedBytes: Int64) {
    guard isActiveDownload(id: id, token: token) else {
      finishTransfer(id: id, token: token, result: .failure(URLError(.cancelled)))
      return
    }
    let task = session.downloadTask(with: url)
    task.taskDescription = id
    activeTasks[id] = task
    cdnPlacements.register(task, .init(localURL: localUrl, expectedBytes: expectedBytes))
    task.resume()
  }

  /// One link refresh per transfer, so a link the server keeps rejecting cannot loop.
  private func takeLinkRefresh(_ token: UUID) -> CDNLinkRefresh? {
    guard !refreshedLinkTokens.contains(token), let refresh = linkRefreshes[token] else { return nil }
    refreshedLinkTokens.insert(token)
    return refresh
  }

  private func releaseLinkRefresh(_ token: UUID) {
    linkRefreshes[token] = nil
    refreshedLinkTokens.remove(token)
  }

  private struct CDNSource {
    let localURL: URL
    let expectedBytes: Int64
    let startedAt: Date
    let afterFallback: Bool

    func record(_ outcome: DownloadTelemetry.Outcome, downloadID: String) {
      DownloadTelemetry.record(
        outcome, transport: .cdn, downloadID: downloadID, expectedBytes: expectedBytes, startedAt: startedAt,
        afterFallback: afterFallback
      )
    }
  }
  private var cdnSources: [UUID: CDNSource] = [:]

  private func startNativeDownload(
    id: String, token: UUID, url: URL?, localUrl: URL, expectedBytes: Int64,
    operation: @escaping NativeDownloadOperation
  ) {
    let throttler = progressThrottler
    let startedAt = Date()
    let record: @Sendable (DownloadTelemetry.Outcome) -> Void = { outcome in
      DownloadTelemetry.record(outcome, transport: .native, downloadID: id, expectedBytes: expectedBytes, startedAt: startedAt)
    }
    // The CDN range fallback runs inside the native operation, on the same partial.
    let recordRangeFallback: @Sendable (_ native: any Error, _ cdn: DownloadTelemetry.Outcome) -> Void = { native, cdn in
      record(.fallback(DownloadTelemetry.errorClass(native)))
      DownloadTelemetry.record(
        cdn, transport: .cdn, downloadID: id, expectedBytes: expectedBytes, startedAt: startedAt, afterFallback: true
      )
    }
    nativeTasks[token] = Task { [weak self] in
      guard let self else { return }
      defer { self.nativeTasks[token] = nil }
      do {
        try Task.checkCancellation()
        let outcome = try await operation(localUrl) { [weak self] received, total in
          guard throttler.shouldPublish(id: id) else { return }
          Task { @MainActor [weak self] in
            guard let self, self.isActiveDownload(id: id, token: token), self.nativeTasks[token] != nil else { return }
            self.publishProgress(.transferring(id: id, bytesReceived: received, totalBytes: total))
          }
        }
        let sharedFile = outcome.file
        var file = sharedFile
        var ownsFile = sharedFile == localUrl
        do {
          try Task.checkCancellation()
          try self.ensureActiveDownload(id: id, token: token)
          if sharedFile != localUrl {
            // Duplicate native identities can originate in different local rows.
            // Give each cache owner a no-overwrite link without copying 500 MB.
            try FileManager.default.linkItem(at: sharedFile, to: localUrl)
            file = localUrl
            ownsFile = true
          }
          // Every range was checked against the size the server reported for the file, so the
          // size stored with the message is the one to doubt; refetching would get the same bytes.
          if let mismatch = try DownloadedFileValidation.validateCDNFile(at: file, expectedByteCount: expectedBytes) {
            self.log.warning("Native file size differs from its metadata for \(id): \(mismatch); keeping the verified file")
          }
        } catch {
          if ownsFile { try? FileManager.default.removeItem(at: file) }
          throw error
        }
        self.nativeTasks[token] = nil
        self.finishTransfer(id: id, token: token, result: .success(file))
        if let native = outcome.fallback { recordRangeFallback(native, .success) } else { record(.success) }
      } catch {
        guard self.activeDownloadTokens[id] == token else {
          record(.canceled)
          return
        }
        if let failure = error as? NativeRangeFallbackFailure {
          // Both transports already worked on this file's partial; a whole-file CDN restart
          // would only download the same bytes again. Unless the CDN's object changed: that
          // partial is gone, and the whole file is a clean restart.
          self.nativeTasks[token] = nil
          let canceled = Task.isCancelled || !self.isActiveDownload(id: id, token: token) || Self.isCancellation(failure.cdn)
          recordRangeFallback(failure.native, canceled ? .canceled : .failed(DownloadTelemetry.errorClass(failure.cdn)))
          if !canceled, failure.cdn as? CDNRangeError == .objectChanged, let url {
            self.log.warning("CDN object changed during the range fallback for \(id); restarting the whole file")
            self.startCDNDownload(
              id: id, token: token, url: url, localUrl: localUrl, expectedBytes: expectedBytes, afterFallback: true
            )
            return
          }
          self.finishTransfer(id: id, token: token, result: .failure(
            self.isActiveDownload(id: id, token: token) ? failure.cdn : URLError(.cancelled)
          ))
          return
        }
        // The operation has returned only after its child ranges and file handle
        // have settled. Relinquish native ownership before admitting CDN fallback.
        self.nativeTasks[token] = nil
        let canceled = Task.isCancelled || !self.isActiveDownload(id: id, token: token) || Self.isCancellation(error)
        let permission = NativeMessageFileDownload.isPermissionFailure(error)
        if !canceled, !permission, let url {
          self.log.warning(Self.nativeFallbackLog(error))
          record(.fallback(DownloadTelemetry.errorClass(error)))
          self.startCDNDownload(
            id: id, token: token, url: url, localUrl: localUrl, expectedBytes: expectedBytes, afterFallback: true
          )
        } else {
          record(canceled ? .canceled : permission ? .permission : .failed(DownloadTelemetry.errorClass(error)))
          self.finishTransfer(id: id, token: token, result: .failure(
            self.isActiveDownload(id: id, token: token) ? error : URLError(.cancelled)
          ))
        }
      }
    }
  }

  private static func nativeFallbackLog(_ error: any Error) -> String {
    if case let .rpcError(code, _, status)? = error as? RealtimeDirectRpcError {
      return "native_fallback class=rpc status=\(status) code=\(code.rawValue)"
    }
    let errorClass = DownloadTelemetry.errorClass(error)
    return "native_fallback class=\(errorClass.name)" + (errorClass.code.map { " code=\($0)" } ?? "")
  }

  private var downloadCompletions: [String: DownloadCompletion] = [:]

  private func finishTransfer(id: String, token: UUID, result: Result<URL, Error>) {
    guard activeDownloadTokens[id] == token else {
      if case let .success(url) = result { try? FileManager.default.removeItem(at: url) }
      return
    }
    #if os(macOS)
    if case let .success(url) = result { FileQuarantine.markDownloaded(url) }
    #endif
    let completion = downloadCompletions.removeValue(forKey: id)
    let joined = joinedCompletions.removeValue(forKey: token) ?? []
    activeTasks[id] = nil
    if let source = cdnSources.removeValue(forKey: token) {
      switch result {
      case .success: source.record(.success, downloadID: id)
      case let .failure(error):
        source.record(Self.isCancellation(error) ? .canceled : .failed(DownloadTelemetry.errorClass(error)), downloadID: id)
      }
    }
    if case let .failure(error) = result { failDownload(id: id, token: token, error: error) }
    completion?.handler(result)
    for handler in joined { handler(token, result) }
    if activeDownloadTokens[id] == token, finalizationTasks[id]?.token != token {
      activeDownloadTokens[id] = nil
      accountTokens[token] = nil
      downloadLocations[token] = nil
      releaseLinkRefresh(token)
    }
  }

  private func updateProgress(
    id: String,
    task: URLSessionTask,
    bytesReceived: Int64,
    totalBytes: Int64
  ) {
    guard let activeTask = activeTasks[id], activeTask === task,
          let token = activeDownloadTokens[id], isActiveDownload(id: id, token: token) else { return }
    let progress = DownloadProgress.transferring(id: id, bytesReceived: bytesReceived, totalBytes: totalBytes)
    publishProgress(progress)
  }

  private func completeDownload(
    id: String,
    task: URLSessionTask,
    location: URL?,
    error: Error?,
    sourceSession: URLSession,
    alreadyPlaced: Bool = false
  ) {
    guard sourceSession === session else {
      if let location { try? FileManager.default.removeItem(at: location) }
      return
    }
    guard let activeTask = activeTasks[id], activeTask === task else {
      if let location { try? FileManager.default.removeItem(at: location) }
      return
    }

    guard let token = activeDownloadTokens[id], let source = cdnSources[token] else { return }
    if !isActiveDownload(id: id, token: token) {
      if let location { try? FileManager.default.removeItem(at: location) }
      finishTransfer(id: id, token: token, result: .failure(URLError(.cancelled)))
      return
    }
    if let error {
      if case let .httpStatus(status)? = error as? FileDownloadValidationError,
         MediaLinkExpiry.isLinkRejection(statusCode: status),
         let stale = task.originalRequest?.url,
         let refresh = takeLinkRefresh(token)
      {
        // The stored link expired or was revoked: refresh it through the message once.
        activeTasks[id] = nil
        Task { [weak self] in
          let fresh = await refresh(stale)
          guard let self else { return }
          guard let fresh else {
            self.finishTransfer(id: id, token: token, result: .failure(error))
            return
          }
          self.log.debug("Retrying \(id) with a refreshed link after HTTP \(status)")
          self.launchCDNTask(
            id: id, token: token, url: fresh, localUrl: source.localURL, expectedBytes: source.expectedBytes
          )
        }
        return
      }
      finishTransfer(id: id, token: token, result: .failure(error))
    } else if let location, alreadyPlaced {
      // Validated and moved into place on the delegate queue.
      finishTransfer(id: id, token: token, result: .success(location))
    } else if let location {
      do {
        try DownloadedFileValidation.validateContentType(task.response, for: source.localURL)
        if let mismatch = try DownloadedFileValidation.validateCDNFile(
          at: location, expectedByteCount: source.expectedBytes
        ) {
          log.warning("CDN file size mismatch for \(id): \(mismatch); accepting legacy object")
        }
        try FileManager.default.moveItem(at: location, to: source.localURL)
        finishTransfer(id: id, token: token, result: .success(source.localURL))
      } catch {
        try? FileManager.default.removeItem(at: location)
        finishTransfer(id: id, token: token, result: .failure(error))
      }
    }
  }

  private func failDownload(id: String, token: UUID, error: Error) {
    guard isActiveDownload(id: id, token: token) else { return }
    guard !Self.isCancellation(error) else {
      clearRetainedProgress(id: id)
      return
    }
    publishProgress(DownloadProgress.failed(id: id, error: error))
  }

  private func succeedDownload(id: String, token: UUID) {
    guard isActiveDownload(id: id, token: token) else { return }
    let lastProgress = currentProgress(for: id) ?? DownloadProgress(id: id, bytesReceived: 0, totalBytes: 0)
    let totalBytes = max(lastProgress.totalBytes, lastProgress.bytesReceived)
    publishProgress(DownloadProgress.completed(id: id, totalBytes: totalBytes))
  }

  func finalizeDocumentDownload(
    id: String, token: UUID, fileURL: URL,
    persist: @escaping @MainActor () async throws -> Void,
    completion: @escaping (Result<URL, Error>) -> Void
  ) {
    startFinalization(id: id, token: token) { [weak self] in
      guard let self else { return }
      do {
        try Task.checkCancellation()
        try self.ensureActiveDownload(id: id, token: token)
        try await persist()
        // Reset may fence this account while the cache commit is in flight.
        // Keep a successfully committed file, but don't deliver it to a new session.
        guard self.isActiveDownload(id: id, token: token) else {
          completion(.failure(URLError(.cancelled)))
          return
        }
        self.succeedDownload(id: id, token: token)
        completion(.success(fileURL))
      } catch {
        try? FileManager.default.removeItem(at: fileURL)
        if self.isActiveDownload(id: id, token: token), !Self.isCancellation(error) {
          self.log.error("Error saving document download", error: error)
        }
        self.failDownload(id: id, token: token, error: error)
        completion(.failure(error))
      }
    }
  }

  private func startFinalization(
    id: String,
    token: UUID,
    operation: @escaping @MainActor () async -> Void
  ) {
    guard isActiveDownload(id: id, token: token) else { return }
    let task = Task { @MainActor [weak self] in
      await operation()
      self?.finishFinalization(id: id, token: token)
    }
    finalizationTasks[id] = FinalizationTask(token: token, task: task)
  }

  private func finishFinalization(id: String, token: UUID) {
    guard finalizationTasks[id]?.token == token else { return }
    finalizationTasks[id] = nil
    if activeDownloadTokens[id] == token {
      activeDownloadTokens[id] = nil
      accountTokens[token] = nil
      downloadLocations[token] = nil
      releaseLinkRefresh(token)
    }
  }

  private func isActiveDownload(id: String, token: UUID) -> Bool {
    guard activeDownloadTokens[id] == token else { return false }
    if let account = accountTokens[token] { return (try? auth.validateAccountMutation(account)) != nil }
    return true
  }

  private func ensureActiveDownload(id: String, token: UUID) throws {
    guard isActiveDownload(id: id, token: token) else {
      throw CancellationError()
    }
  }

  private func clearRetainedProgress(id: String) {
    latestProgress.removeValue(forKey: id)
    finishProgressPublisher(id: id)
    terminalStateKeys.remove(id)
    inactivePublisherKeys.remove(id)
    progressThrottler.remove(id)
  }

  private func prepareForActiveDownload(id: String) {
    latestProgress.removeValue(forKey: id)
    terminalStateKeys.remove(id)
    inactivePublisherKeys.remove(id)
    progressThrottler.remove(id)
  }

  func retainedProgressPublisherCount() -> Int {
    progressPublishers.count
  }

  public nonisolated static func isCancellation(_ error: Error) -> Bool {
    if error is CancellationError { return true }
    let nsError = error as NSError
    return nsError.domain == NSURLErrorDomain && nsError.code == NSURLErrorCancelled
  }
}

// MARK: - URLSessionDownloadDelegate

extension FileDownloader: URLSessionDownloadDelegate {
  public nonisolated func urlSession(
    _ session: URLSession,
    downloadTask: URLSessionDownloadTask,
    didFinishDownloadingTo location: URL
  ) {
    guard let taskId = downloadTask.taskDescription else { return }

    log.debug("Download finished for task \(taskId)")

    // The system deletes the file when this method returns, so move it now.
    do {
      try DownloadedFileValidation.validateHTTPResponse(downloadTask.response)
      let placedURL: URL
      let alreadyPlaced: Bool
      if let placement = cdnPlacements.take(downloadTask) {
        // Validate and move here, off the main thread: a large file costs a rename, not a copy.
        try DownloadedFileValidation.validateContentType(downloadTask.response, for: placement.localURL)
        if let mismatch = try DownloadedFileValidation.validateCDNFile(
          at: location, expectedByteCount: placement.expectedBytes
        ) {
          log.warning("CDN file size mismatch for \(taskId): \(mismatch); accepting legacy object")
        }
        try FileManager.default.createDirectory(
          at: placement.localURL.deletingLastPathComponent(), withIntermediateDirectories: true
        )
        try FileManager.default.moveItem(at: location, to: placement.localURL)
        placedURL = placement.localURL
        alreadyPlaced = true
      } else {
        placedURL = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.copyItem(at: location, to: placedURL)
        alreadyPlaced = false
      }

      DispatchQueue.main.async {
        self.completeDownload(
          id: taskId,
          task: downloadTask,
          location: placedURL,
          error: nil,
          sourceSession: session,
          alreadyPlaced: alreadyPlaced
        )
      }
    } catch {
      _ = cdnPlacements.take(downloadTask)
      let downloadError = error
      DispatchQueue.main.async {
        self.log.error("Error validating or copying downloaded file", error: downloadError)
        self.completeDownload(
          id: taskId,
          task: downloadTask,
          location: nil,
          error: downloadError,
          sourceSession: session
        )
      }
    }
  }

  public nonisolated func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
    guard let taskId = task.taskDescription else { return }
    // Runs after didFinishDownloadingTo; only failed tasks still hold a placement.
    _ = cdnPlacements.take(task)

    Task { @MainActor in
      completeDownload(id: taskId, task: task, location: nil, error: error, sourceSession: session)
    }
  }

  public nonisolated func urlSession(
    _ session: URLSession,
    downloadTask: URLSessionDownloadTask,
    didWriteData bytesWritten: Int64,
    totalBytesWritten: Int64,
    totalBytesExpectedToWrite: Int64
  ) {
    guard let taskId = downloadTask.taskDescription else { return }

    guard progressThrottler.shouldPublish(id: taskId) else { return }

    Task { @MainActor in
      updateProgress(
        id: taskId,
        task: downloadTask,
        bytesReceived: totalBytesWritten,
        totalBytes: totalBytesExpectedToWrite
      )
    }
  }
}


/// Destination of each CDN task, shared between the main actor and the URLSession delegate queue.
final class CDNPlacements: @unchecked Sendable {
  struct Placement: Sendable {
    let localURL: URL
    let expectedBytes: Int64
  }

  private let lock = NSLock()
  private var byTask: [ObjectIdentifier: Placement] = [:]

  func register(_ task: URLSessionTask, _ placement: Placement) {
    lock.withLock { byTask[ObjectIdentifier(task)] = placement }
  }

  func take(_ task: URLSessionTask) -> Placement? {
    lock.withLock { byTask.removeValue(forKey: ObjectIdentifier(task)) }
  }
}
