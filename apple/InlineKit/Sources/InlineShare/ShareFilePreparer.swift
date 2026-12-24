import AVFoundation
import Foundation
import ImageIO
import InlineKit
import Logger
import UniformTypeIdentifiers

/// A file ready to upload, in the share's workspace.
struct PreparedShareFile: Sendable {
  struct Video: Sendable, Equatable {
    var width: Int
    var height: Int
    var duration: Int
    var hasAudio: Bool?
    var isAnimated = false
  }

  var url: URL
  var name: String
  var mimeType: String
  var kind: ShareFileKind
  var video: Video?
  /// JPEG, for a video or a document.
  var thumbnail: Data?

  /// The file's size now, or 0.
  var byteCount: Int64 {
    let size = try? FileManager.default.attributesOfItem(atPath: url.path)[.size] as? NSNumber
    return size?.int64Value ?? 0
  }
}

protocol ShareFilePreparing: Sendable {
  func prepare(_ file: ShareFile) async throws -> PreparedShareFile
}

/// Reads a shared file and makes it what the app itself would send: photos resized and without
/// camera, place or time details, videos re-encoded as MP4, GIFs as animations.
struct ShareFilePreparer: ShareFilePreparing {
  let workspace: ShareWorkspace

  /// 720p. Decoding 1080p needs most of the 120 MB iOS gives an extension.
  private static let maximumWebMPixels = 1_280 * 720
  private static let log = Log.scoped("ShareFilePreparer")

  /// A shared file copied into the workspace.
  struct Loaded: Sendable {
    var url: URL
    var name: String
    var typeIdentifier: String?
    var kind: ShareFileKind
  }

  func prepare(_ file: ShareFile) async throws -> PreparedShareFile {
    let loaded = try await load(file)
    try Task.checkCancellation()
    var prepared = try await prepare(loaded)
    try Task.checkCancellation()
    if prepared.kind == .document, prepared.thumbnail == nil {
      prepared.thumbnail = await DocumentThumbnailIntegration.generate(at: prepared.url)?.jpegData
    }
    try checkSize(prepared)
    return prepared
  }

  // MARK: Reading

  private func load(_ file: ShareFile) async throws -> Loaded {
    switch file.source {
    case let .url(url):
      return try loaded(from: url, for: file)
    case let .provider(provider, typeIdentifier):
      // Files gives a URL to the file itself, which only the item payload has.
      if typeIdentifier == UTType.fileURL.identifier {
        return try await loadItem(provider, typeIdentifier: typeIdentifier, for: file)
      }
      do {
        return try await loadFile(provider, typeIdentifier: typeIdentifier, for: file)
      } catch let error as ShareError {
        throw error
      } catch {
        try Task.checkCancellation()
        Self.log.warning("No file representation, trying the item (\(typeIdentifier)): \(error.localizedDescription)")
        return try await loadItem(provider, typeIdentifier: typeIdentifier, for: file)
      }
    }
  }

  /// How long an app may take to hand over a file without reporting progress. Behind a link to a
  /// file in iCloud Drive is the whole download, which reports none. Cancel works all along.
  private static func patience(typeIdentifier: String) -> Duration {
    typeIdentifier == UTType.fileURL.identifier ? .seconds(30 * 60) : .seconds(120)
  }

  private func loadFile(_ provider: NSItemProvider, typeIdentifier: String, for file: ShareFile) async throws -> Loaded {
    try await load(file, typeIdentifier: typeIdentifier) { load in
      provider.loadFileRepresentation(forTypeIdentifier: typeIdentifier) { url, error in
        guard !load.isDone else { return }
        // The provider's file is gone once this returns, so it is copied here.
        let result = Result { () throws -> Loaded in
          guard let url else { throw error ?? CocoaError(.fileReadUnknown) }
          let copy = try loaded(from: url, for: file)
          if UTType(typeIdentifier)?.conforms(to: .text) == true, let text = Self.archivedText(at: copy.url) {
            try Data(text.utf8).write(to: copy.url)
          }
          return copy
        }
        if !load.finish(result), case let .success(late) = result { try? FileManager.default.removeItem(at: late.url) }
      }
    }
  }

  private func load(
    _ file: ShareFile, typeIdentifier: String, start: (ShareProviderLoad<Loaded>) -> Progress?
  ) async throws -> Loaded {
    do {
      return try await ShareProviderLoad<Loaded>().value(
        patience: Self.patience(typeIdentifier: typeIdentifier), start: start
      )
    } catch is ShareProviderStalled {
      Self.log.warning("A shared file never arrived")
      throw ShareError.unreadable(name: file.name)
    }
  }

  private func loadItem(_ provider: NSItemProvider, typeIdentifier: String, for file: ShareFile) async throws -> Loaded {
    try await load(file, typeIdentifier: typeIdentifier) { load in
      provider.loadItem(forTypeIdentifier: typeIdentifier, options: nil) { item, error in
        guard !load.isDone else { return }
        let result = Result { () throws -> Loaded in
          guard let item else {
            if let error { Self.log.warning("Couldn't read a shared file (\(typeIdentifier)): \(error)") }
            throw ShareError.unreadable(name: file.name)
          }
          return try loaded(fromItem: item, for: file)
        }
        if !load.finish(result), case let .success(late) = result { try? FileManager.default.removeItem(at: late.url) }
      }
      return nil
    }
  }

  private func loaded(from url: URL, for file: ShareFile) throws -> Loaded {
    let name = ShareFileNames.name(suggested: file.suggestedName, fileURL: url, typeIdentifier: file.typeIdentifier)
    let copy = try workspace.copy(url, name: name)
    let kind = file.kind == .document
      ? ShareFileTypes.kind(of: copy, suggestedName: name, typeIdentifier: file.typeIdentifier)
      : file.kind
    return Loaded(url: copy, name: name, typeIdentifier: file.typeIdentifier, kind: kind)
  }

  private func loaded(fromItem item: any NSSecureCoding, for file: ShareFile) throws -> Loaded {
    if let url = Self.fileURL(from: item, typeIdentifier: file.typeIdentifier) { return try loaded(from: url, for: file) }

    var data = item as? Data
    var typeIdentifier = file.typeIdentifier
    if data == nil, file.kind == .photo, let image = item as? PlatformImage {
      // A screenshot shared straight from its editor is an image in memory, not a file.
      data = try MediaSendPreparation.preparePhoto(.platformImage(image)).data
    }
    if data == nil, let text = Self.text(from: item), typeIdentifier.flatMap({ UTType($0) })?.conforms(to: .text) == true {
      data = Data(text.utf8)
    }
    guard let data else { throw ShareError.unreadable(name: file.name) }
    if file.kind == .photo {
      let source = CGImageSourceCreateWithData(data as CFData, [kCGImageSourceShouldCache: false] as CFDictionary)
      guard let type = source.flatMap({ CGImageSourceGetType($0) }) as String?,
            UTType(type)?.conforms(to: .image) == true
      else { throw ShareError.unreadable(name: file.name) }
      typeIdentifier = type
    }
    let name = if file.kind == .photo, let ext = typeIdentifier.flatMap({ UTType($0)?.preferredFilenameExtension }) {
      ShareFileNames.replacingExtension(of: file.name, with: ext, fallback: "photo")
    } else {
      file.name
    }
    return try Loaded(
      url: workspace.write(data, name: name), name: name, typeIdentifier: typeIdentifier, kind: file.kind
    )
  }

  /// The text in a file the system made of a string, plain or formatted: it writes an archive of
  /// it, not its text.
  private static func archivedText(at url: URL) -> String? {
    guard let data = try? Data(contentsOf: url, options: .mappedIfSafe), data.starts(with: Data("bplist00".utf8)) else { return nil }
    let item = try? NSKeyedUnarchiver.unarchivedObject(ofClasses: [NSString.self, NSAttributedString.self], from: data)
    return text(from: item)
  }

  private static func text(from item: Any?) -> String? {
    item as? String ?? (item as? NSAttributedString)?.string
  }

  /// The file an item payload names: a URL, or its text as a string or bytes.
  private static func fileURL(from item: any NSSecureCoding, typeIdentifier: String?) -> URL? {
    let url: URL? = switch item {
    case let url as URL: url
    case let text as String: URL(string: text)
    case let data as Data where typeIdentifier == UTType.fileURL.identifier: URL(dataRepresentation: data, relativeTo: nil)
    default: nil
    }
    return url?.isFileURL == true ? url : nil
  }

  // MARK: Preparing

  private func prepare(_ file: Loaded) async throws -> PreparedShareFile {
    switch file.kind {
    case .photo: try await preparePhoto(file)
    case .video: try await prepareVideo(file)
    case .document: document(file)
    }
  }

  private func document(_ file: Loaded) -> PreparedShareFile {
    PreparedShareFile(
      url: file.url,
      name: file.name,
      mimeType: ShareFileTypes.mimeType(typeIdentifier: file.typeIdentifier, name: file.name, fileURL: file.url),
      kind: .document
    )
  }

  private func preparePhoto(_ file: Loaded) async throws -> PreparedShareFile {
    if ShareFileTypes.isGIF(name: file.name, typeIdentifier: file.typeIdentifier), Self.frameCount(of: file.url) > 1 {
      return try await prepareGIF(file)
    }
    let size = MediaSendPreparation.pixelSize(of: .file(file.url))
    let isTooThin = size.map { MediaSendPreparation.shouldSendAsDocument(width: $0.width, height: $0.height) } ?? false
    if !isTooThin {
      do {
        let photo = try MediaSendPreparation.preparePhoto(.file(file.url))
        let name = ShareFileNames.replacingExtension(of: file.name, with: photo.format.toExt(), fallback: "photo")
        let url = try workspace.write(photo.data, name: name)
        try? FileManager.default.removeItem(at: file.url)
        return PreparedShareFile(url: url, name: name, mimeType: photo.format.toMimeType(), kind: .photo)
      } catch {
        Self.log.warning("Couldn't prepare a photo, sending it as a file: \(error.localizedDescription)")
        ExtensionHealth.record("app.fallback", ["fallback_kind": "share_photo_as_document"])
      }
    }
    // Nobody chose to send the original, so a photo that goes as a file keeps no camera, place or
    // time details either. Its own bytes go only when it carries none.
    guard let copy = try MediaSendPreparation.anonymizedFileCopy(of: .file(file.url)) else { return document(file) }
    let name = ShareFileNames.replacingExtension(of: file.name, with: copy.format.toExt(), fallback: "photo")
    return try PreparedShareFile(
      url: workspace.write(copy.data, name: name), name: name, mimeType: copy.format.toMimeType(), kind: .document
    )
  }

  private func prepareGIF(_ file: Loaded) async throws -> PreparedShareFile {
    do {
      let name = ShareFileNames.replacingExtension(of: file.name, with: "mp4", fallback: "animation")
      let gif = try await AnimatedImageVideoConverter.convertGIF(at: file.url, to: workspace.newURL(name: name))
      return PreparedShareFile(
        url: gif.url,
        name: name,
        mimeType: "video/mp4",
        kind: .video,
        video: .init(width: gif.width, height: gif.height, duration: gif.duration, hasAudio: false, isAnimated: true),
        thumbnail: gif.thumbnail.flatMap(Self.jpeg(of:))
      )
    } catch {
      try Task.checkCancellation()
      Self.log.warning("Couldn't convert a GIF, sending it as a file: \(error.localizedDescription)")
      ExtensionHealth.record("app.fallback", ["fallback_kind": "share_gif_as_document"])
      return document(file)
    }
  }

  private func prepareVideo(_ file: Loaded) async throws -> PreparedShareFile {
    let name = ShareFileNames.replacingExtension(of: file.name, with: "mp4", fallback: "video")
    let url = workspace.newURL(name: name)
    if VideoCompressor.systemCannotOpen(file.url) {
      // WebM is converted here. One that can't be, or is too large for the little memory an
      // extension gets, goes as a file, and so do MKV, FLV and WMV.
      do {
        _ = try await VideoCompressor.shared.convertWebM(
          at: file.url,
          to: url,
          maxSourcePixels: Self.maximumWebMPixels,
          maximumBytes: MediaUploadLimits.maximumByteCount(for: .video)
        )
      } catch {
        try Task.checkCancellation()
        Self.log.warning("Couldn't convert a video, sending it as a file: \(error)")
        ExtensionHealth.record("app.fallback", ["fallback_kind": "webm_as_file"])
        return document(file)
      }
    } else {
      // Always a new file: remuxed when already small H.264, otherwise re-encoded for its content.
      // Either way it carries no location or device details. A failure fails the share.
      do {
        let options = await VideoCompressionOptions.upload(for: VideoCompressor.content(of: file.url), savesMemory: true)
        _ = try await VideoCompressor.shared.compressVideo(at: file.url, to: url, options: options)
      } catch {
        try Task.checkCancellation()
        Self.log.warning("Couldn't prepare a video: \(error)")
        throw ShareError.videoFailed(name: file.name)
      }
    }
    // The original is no longer needed, and it can be large.
    try? FileManager.default.removeItem(at: file.url)
    let (video, thumbnail) = try await Self.details(ofVideoAt: url, name: file.name)
    return PreparedShareFile(url: url, name: name, mimeType: "video/mp4", kind: .video, video: video, thumbnail: thumbnail)
  }

  // MARK: Details

  private static func details(ofVideoAt url: URL, name: String) async throws -> (PreparedShareFile.Video, Data?) {
    let asset = AVURLAsset(url: url)
    guard let track = try await asset.loadTracks(withMediaType: .video).first else { throw ShareError.videoFailed(name: name) }
    let (naturalSize, transform) = try await track.load(.naturalSize, .preferredTransform)
    let size = naturalSize.applying(transform)
    let seconds = try await asset.load(.duration).seconds
    let audio = try? await asset.loadTracks(withMediaType: .audio)
    let video = PreparedShareFile.Video(
      width: Int(abs(size.width.rounded())),
      height: Int(abs(size.height.rounded())),
      // A clip under half a second still has a length.
      duration: seconds.isFinite ? max(1, Int(seconds.rounded())) : 0,
      hasAudio: audio.map { !$0.isEmpty }
    )
    guard video.width > 0, video.height > 0, video.duration > 0 else { throw ShareError.videoFailed(name: name) }

    let generator = AVAssetImageGenerator(asset: asset)
    generator.appliesPreferredTrackTransform = true
    let target = CGFloat(MediaSendPreparation.videoThumbnailTarget.maxPixelSize)
    generator.maximumSize = CGSize(width: target, height: target)
    let time = CMTime(seconds: max(0, min(seconds * 0.1, 1)), preferredTimescale: 600)
    let frame = try? await generator.image(at: time).image
    return (video, frame.flatMap(jpeg(of:)))
  }

  private static func frameCount(of url: URL) -> Int {
    CGImageSourceCreateWithURL(url as CFURL, [kCGImageSourceShouldCache: false] as CFDictionary)
      .map(CGImageSourceGetCount) ?? 0
  }

  private static func jpeg(of image: CGImage) -> Data? {
    try? MediaSendPreparation.preparePhoto(.cgImage(image), target: MediaSendPreparation.videoThumbnailTarget).data
  }

  private static func jpeg(of image: PlatformImage) -> Data? {
    try? MediaSendPreparation.preparePhoto(.platformImage(image), target: MediaSendPreparation.videoThumbnailTarget).data
  }

  private func checkSize(_ file: PreparedShareFile) throws {
    let limit = MediaUploadLimits.maximumByteCount(for: file.kind.uploadKind) ?? 0
    guard file.byteCount <= Int64(limit) else { throw ShareError.tooLarge(name: file.name, limit: Int64(limit)) }
    guard file.byteCount > 0 else { throw ShareError.unreadable(name: file.name) }
  }
}
