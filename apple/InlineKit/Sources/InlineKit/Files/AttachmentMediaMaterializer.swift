import Foundation
import Logger
import WebMVideo
#if os(iOS)
import UIKit
#endif

/// Turns a selected attachment into its preferred rich representation without
/// ever making that representation a requirement for retaining the source.
public enum AttachmentMediaMaterializer {
  public enum MaterializationError: Error, LocalizedError {
    /// The video couldn't be prepared, and its file carries (or may carry) camera, place or time
    /// details: it isn't sent as it is unless someone chooses Send as Original.
    case videoNotPrepared

    public var errorDescription: String? {
      switch self {
      case .videoNotPrepared: String(localized: "This video couldn't be prepared for sending.")
      }
    }
  }

  /// Prepares a picked photo for sending (see `MediaSendPreparation`) and keeps its untouched
  /// source for the item's Send as Original option. Images too thin or too small to show as a photo
  /// go as a file, as before.
  public static func photo(
    _ source: MediaSendPreparation.PhotoSource,
    originalFileName: String? = nil,
    content: MediaSendPreparation.PhotoContent? = nil
  ) async throws -> FileMediaItem {
    try await withBareFileFallback {
      try await detached {
        OriginalMediaStore.sweep()
        if let size = MediaSendPreparation.pixelSize(of: source),
           MediaSendPreparation.shouldSendAsDocument(width: size.width, height: size.height)
        {
          return try await document(from: source, fileName: originalFileName)
        }
        let photo = FileMediaItem.photo(try FileCache.savePreparedPhoto(source, content: content))
        retainOriginal(source, fileName: originalFileName, content: content, for: photo)
        return photo
      }
    } fallback: { _ in
      try await document(from: source, fileName: originalFileName)
    }
  }

  /// A decoded image, prepared from `sourceURL` when the encoded file behind it is known.
  public static func image(_ image: PlatformImage, sourceURL: URL? = nil) async throws -> FileMediaItem {
    if let sourceURL {
      return try await photo(.file(sourceURL), originalFileName: sourceURL.lastPathComponent)
    }
    return try await photo(.platformImage(image))
  }

  static func retainOriginal(
    _ source: MediaSendPreparation.PhotoSource,
    fileName: String?,
    content: MediaSendPreparation.PhotoContent? = nil,
    for media: FileMediaItem
  ) {
    do {
      switch source {
      case let .file(url):
        try OriginalMediaStore.retain(copyOf: url, fileName: fileName ?? url.lastPathComponent, for: media)
      case let .data(data):
        let name = fileName ?? "Photo." + (MediaSendPreparation.fileExtension(of: data) ?? "jpg")
        try OriginalMediaStore.retain(data: data, fileName: name, for: media)
      case .cgImage, .platformImage:
        // A camera capture handed over as pixels has no file behind it: keep a full-resolution
        // copy so Send as Original still sends every pixel. Other pixel-only images (pastes,
        // stickers) keep no original, so they stay photos.
        guard content == .camera else { break }
        let full = try MediaSendPreparation.preparePhoto(
          source,
          content: .camera,
          target: .init(maxPixelSize: 100_000, jpegQuality: 0.95)
        )
        try OriginalMediaStore.retain(data: full.data, fileName: fileName ?? "Photo" + full.format.toExt(), for: media)
      }
    } catch {
      Log.shared.warning("Couldn't keep the original photo for sending as a file: \(error.localizedDescription)")
    }
  }

  /// The source as a file and sent as a document, for an image too thin or tiny to show as a photo
  /// or one that couldn't be prepared. Nobody chose Send as Original, so an encoded source goes
  /// untouched only when it carries no camera, place or time details; otherwise it goes as a
  /// full-resolution copy without them, or not at all.
  private static func document(
    from source: MediaSendPreparation.PhotoSource,
    fileName: String?
  ) async throws -> FileMediaItem {
    let stem = { (fallback: String) in fileName.map { ($0 as NSString).deletingPathExtension } ?? fallback }
    if let copy = try MediaSendPreparation.anonymizedFileCopy(of: source) {
      let name = stem("image-\(UUID().uuidString)") + copy.format.toExt()
      return try await documentFromTemporaryFile(named: name) { try copy.data.write(to: $0, options: .atomic) }
    }
    switch source {
    case let .file(url):
      return .document(try await FileCache.saveDocumentWithThumbnail(url: url))
    case let .data(data):
      let name = fileName ?? "image-\(UUID().uuidString)." + (MediaSendPreparation.fileExtension(of: data) ?? "png")
      return try await documentFromTemporaryFile(named: name) { try data.write(to: $0, options: .atomic) }
    case .cgImage, .platformImage:
      let full = try MediaSendPreparation.preparePhoto(source, target: MediaSendPreparation.fileCopyTarget)
      let name = stem("image-\(UUID().uuidString)") + full.format.toExt()
      return try await documentFromTemporaryFile(named: name) { try full.data.write(to: $0, options: .atomic) }
    }
  }

  private static func documentFromTemporaryFile(
    named name: String,
    write: (URL) throws -> Void
  ) async throws -> FileMediaItem {
    let folder = FileHelpers.getTrueTemporaryDirectory().appendingPathComponent(UUID().uuidString, isDirectory: true)
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: folder) }
    let url = folder.appendingPathComponent(OriginalMediaStore.safeFileName(name))
    try write(url)
    return .document(try await FileCache.saveDocumentWithThumbnail(url: url))
  }

  /// Runs decode and disk work off the caller's thread, cancelling with the caller.
  private static func detached<Value: Sendable>(
    _ work: @escaping @Sendable () async throws -> Value
  ) async throws -> Value {
    let worker = Task.detached(priority: .userInitiated) {
      try Task.checkCancellation()
      return try await work()
    }
    return try await withTaskCancellationHandler {
      try await worker.value
    } onCancel: {
      worker.cancel()
    }
  }

  public static func video(
    _ url: URL,
    thumbnail: PlatformImage? = nil,
    originalFileName: String? = nil
  ) async throws -> FileMediaItem {
    // Off this thread: drafts nobody sent may have left originals behind.
    Task.detached(priority: .utility) { OriginalMediaStore.sweep() }
    let hasAccess = url.startAccessingSecurityScopedResource()
    defer { if hasAccess { url.stopAccessingSecurityScopedResource() } }
    guard VideoCompressor.isWebM(url) else {
      return try await video(from: url, isWebM: false, thumbnail: thumbnail, originalFileName: originalFileName)
    }
    #if os(iOS)
    return try await withOwnCopy(of: url) {
      try await video(from: $0, isWebM: true, thumbnail: thumbnail, originalFileName: originalFileName)
    }
    #else
    return try await video(from: url, isWebM: true, thumbnail: thumbnail, originalFileName: originalFileName)
    #endif
  }

  private static func video(
    from url: URL,
    isWebM: Bool,
    thumbnail: PlatformImage?,
    originalFileName: String?
  ) async throws -> FileMediaItem {
    try await withBareFileFallback {
      // Apple's frameworks and the server take no WebM: it goes as an MP4 converted here, and
      // Send as Original sends the WebM.
      let converted = isWebM ? try await convertedWebM(url) : nil
      defer { if let converted { try? FileManager.default.removeItem(at: converted) } }
      let video = FileMediaItem.video(try await FileCache.saveVideo(url: converted ?? url, thumbnail: thumbnail))
      do {
        try OriginalMediaStore.retain(copyOf: url, fileName: originalFileName, for: video)
      } catch {
        Log.shared.warning("Couldn't keep the original video for sending as a file: \(error.localizedDescription)")
      }
      return video
    } fallback: { error in
      // Files have the same limit as videos, and a video's upload is no larger than the file. A
      // converted WebM can be, so the WebM may still fit as a file.
      if error is AttachmentSizeLimitError, !isWebM { throw error }
      // Nobody chose Send as Original: a file that may carry camera, place or time details
      // doesn't go as it is, unless it's a format no Apple device can open or clean.
      if !VideoContainer.isUnsupportedBySystem(url),
         await OriginalMediaStore.videoMayCarryIdentifyingMetadata(url)
      {
        throw MaterializationError.videoNotPrepared
      }
      let document = FileMediaItem.document(try await FileCache.saveDocumentWithThumbnail(url: url))
      // A WebM whose conversion stopped partway (out of time, the app suspended, a full disk) can
      // switch back to a video to try again. One the conversion can't take would be refused again.
      if !isWebM || refusesWebMAgain(error) { OriginalMediaStore.markSentOnlyAsFile(document) }
      return document
    }
  }

  /// Hands `work` a copy under the same name, so it can outlast the file itself: iOS deletes a
  /// picked file after a minute, and converting a video can take longer. (A Mac leaves a dropped
  /// file where it is, and copying one from an external drive would take a while.) On the same volume the
  /// copy is a clone, which takes no time or space. Without room for one, `work` gets the file.
  static func withOwnCopy<Value: Sendable>(
    of url: URL,
    _ work: @Sendable (URL) async throws -> Value
  ) async throws -> Value {
    let folder = FileHelpers.getTrueTemporaryDirectory().appendingPathComponent(UUID().uuidString, isDirectory: true)
    defer { try? FileManager.default.removeItem(at: folder) }
    let copy = try? await detached {
      try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
      let copy = folder.appendingPathComponent(url.lastPathComponent)
      try FileManager.default.copyItem(at: url, to: copy)
      return copy
    }
    try Task.checkCancellation()
    return try await work(copy ?? url)
  }

  private static func convertedWebM(_ url: URL) async throws -> URL {
    #if os(iOS)
    // iOS stops the encoder in a suspended app: this asks for time to finish when the app leaves
    // the screen partway.
    let backgroundTime = await ConversionBackgroundTime()
    defer { Task { await backgroundTime.end() } }
    #endif
    do {
      return try await VideoCompressor.shared.convertWebM(at: url)
    } catch {
      if !Task.isCancelled {
        Log.shared.warning("Couldn't convert a WebM video, sending it as a file: \(error)")
        PerformanceTrace.healthEvent("app.fallback", data: [
          "fallback_kind": "webm_as_file",
          "error_class": refusesWebMAgain(error) ? "invalid" : error is TransferPreparationError ? "timeout" : "other",
        ])
      }
      throw error
    }
  }

  /// Whether converting a WebM failed on the file itself, so trying again would fail the same way.
  static func refusesWebMAgain(_ error: any Error) -> Bool {
    switch error {
    case is AttachmentSizeLimitError: true
    case let error as WebMVideoConversionError: error != .writerFailed
    default: false
    }
  }

  public static func animatedImage(_ url: URL, originalFileName: String? = nil) async throws -> FileMediaItem {
    try await withBareFileFallback {
      let video = FileMediaItem.video(try await FileCache.saveAnimatedImageAsVideo(url: url))
      retainAnimationOriginal(url, fileName: originalFileName, for: video)
      return video
    } fallback: { _ in
      .document(try await FileCache.saveDocumentWithThumbnail(url: url))
    }
  }

  /// Keeps the GIF behind an animation converted to video: Send as Original sends the GIF, not
  /// the converted video. Call before the source file is removed.
  public static func retainAnimationOriginal(_ url: URL, fileName: String? = nil, for video: FileMediaItem) {
    do {
      try OriginalMediaStore.retain(copyOf: url, fileName: fileName ?? url.lastPathComponent, for: video)
    } catch {
      Log.shared.warning("Couldn't keep the original animation for sending as a file: \(error.localizedDescription)")
    }
  }

  public static func file(_ url: URL) async throws -> FileMediaItem {
    let worker = Task.detached(priority: .userInitiated) { try FolderArchive.createIfDirectory(at: url) }
    let archive = try await withTaskCancellationHandler {
      try await worker.value
    } onCancel: { worker.cancel() }
    if let archive {
      defer { try? FileManager.default.removeItem(at: archive.deletingLastPathComponent()) }
      return .document(try await FileCache.saveDocumentWithThumbnail(url: archive))
    }
    return .document(try await FileCache.saveDocumentWithThumbnail(url: url))
  }

  /// `fallback` gets the error that stopped `preferred`.
  static func withBareFileFallback<Value: Sendable>(
    _ preferred: @Sendable () async throws -> Value,
    fallback: @Sendable (any Error) async throws -> Value
  ) async throws -> Value {
    try Task.checkCancellation()
    do {
      return try await preferred()
    } catch {
      guard !Task.isCancelled, !(error is CancellationError) else {
        throw CancellationError()
      }
      try Task.checkCancellation()
      return try await fallback(error)
    }
  }
}

#if os(iOS)
/// Background time for one conversion. Ends with it, or when iOS takes the time back.
@MainActor
private final class ConversionBackgroundTime {
  private var task = UIBackgroundTaskIdentifier.invalid

  init() {
    task = UIApplication.shared.beginBackgroundTask(withName: "Converting a video") {
      MainActor.assumeIsolated { self.end() }
    }
  }

  func end() {
    guard task != .invalid else { return }
    UIApplication.shared.endBackgroundTask(task)
    task = .invalid
  }
}
#endif
