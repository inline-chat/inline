import Foundation
import InlineKit
import Kingfisher

/// One photo source for circular avatars and full-size previews.
///
/// A user with a photo ID loads the size that fills the view, downloaded natively by (user, photo
/// ID, size) and cached by (photo ID, size): a new photo is a new key, so nothing goes stale.
/// Users whose photo exists only as an original, and a photo this device just picked, load from
/// their URL as before.
public struct UserAvatarImageSource: Sendable {
  public enum Origin: Sendable, Hashable {
    case url(URL)
    case peerPhoto(userID: Int64, photoID: Int64, size: ProfilePhotoSize)
  }

  public let origin: Origin
  public let cacheKey: String

  /// The URL a legacy source loads; nil for a peer photo size.
  public var url: URL? {
    if case let .url(url) = origin { return url }
    return nil
  }

  public var kingfisherSource: Kingfisher.Source {
    switch origin {
    case let .url(url):
      url.convertToSource(overrideCacheKey: cacheKey)
    case let .peerPhoto(userID, photoID, size):
      .provider(PeerPhotoImageDataProvider(cacheKey: cacheKey, userID: userID, photoID: photoID, size: size))
    }
  }

  /// `pointSize` is the drawn side in points; nil asks for the original, for previews.
  public init?(user: User, scale: CGFloat = 1, pointSize: CGFloat? = nil) {
    self.init(
      userID: user.id,
      photoID: user.profilePhotoId,
      identity: user.stableAvatarIdentity,
      remoteURL: user.getRemoteURL(),
      localURL: user.getLocalURL(),
      scale: scale,
      pointSize: pointSize
    )
  }

  init?(
    userID: Int64,
    photoID: Int64? = nil,
    identity: String?,
    remoteURL: URL?,
    localURL: URL?,
    scale: CGFloat,
    pointSize: CGFloat? = nil,
    prefersExplicitLocalSource: Bool = false
  ) {
    let scaleKey = Int((max(scale, 1) * 100).rounded())
    // A photo this device just picked shows from its file until the view is given the new photo.
    if let photoID, !prefersExplicitLocalSource {
      let size = ProfilePhotoSize.fitting(pixels: pointSize.map { $0 * max(scale, 1) })
      origin = .peerPhoto(userID: userID, photoID: photoID, size: size)
      cacheKey = Self.peerPhotoCacheKey(photoID: photoID, size: size, scaleKey: scaleKey)
      return
    }

    // Legacy local files may contain a previous photo or a processed thumbnail.
    // The server's photo reference is authoritative; Kingfisher retains its original for offline use.
    let localURL = localURL.flatMap { url in
      FileManager.default.fileExists(atPath: url.path) ? url : nil
    }
    let hasVerifiedLocalOriginal = localURL?.lastPathComponent.hasPrefix(User.remoteProfilePhotoCacheFilePrefix) == true
    let preferredLocal = prefersExplicitLocalSource || hasVerifiedLocalOriginal ? localURL : nil
    guard let url = preferredLocal ?? remoteURL ?? localURL else { return nil }
    origin = .url(url)
    let photoIdentity: String
    if let identity, !identity.hasPrefix("local:") {
      photoIdentity = identity
    } else {
      photoIdentity = url.absoluteString
    }
    let sourceKey = remoteURL == nil || prefersExplicitLocalSource ? url.absoluteString : "remote"
    cacheKey = "user-avatar:v3:\(userID):scale\(scaleKey):\(photoIdentity):\(sourceKey)"
  }

  /// Sizes of a photo never change, so the key needs no user or URL.
  static func peerPhotoCacheKey(photoID: Int64, size: ProfilePhotoSize, scaleKey: Int) -> String {
    "peer-photo:v1:\(photoID):\(size.rawValue):scale\(scaleKey)"
  }

  /// Stores bytes this device already has (the photo it just uploaded) as every size of the new
  /// photo, so its own avatar never downloads again. Views downsample them as they do a download.
  @MainActor
  public static func seed(photoID: Int64, data: Data, scale: CGFloat) {
    let scaleKey = Int((max(scale, 1) * 100).rounded())
    for size in ProfilePhotoSize.allCases {
      KingfisherManager.shared.cache.storeToDisk(data, forKey: peerPhotoCacheKey(photoID: photoID, size: size, scaleKey: scaleKey))
    }
  }

  @MainActor
  public func originalImageData() async throws -> Data {
    try await originalImageData(using: .shared)
  }

  /// Returns the photo's original bytes without re-encoding a cached image, which took hundreds of
  /// milliseconds on the main thread for large photos.
  @MainActor
  func originalImageData(using manager: KingfisherManager, onlyFromCache: Bool = false) async throws -> Data {
    let cache = manager.cache
    // Avatar views use `.cacheOriginalImage()`, which stores the downloaded bytes under the bare key.
    await Self.waitForPendingDiskWrites(in: cache)
    if let data = await Self.readFile(at: URL(fileURLWithPath: cache.cachePath(forKey: cacheKey))) {
      return data
    }
    if let url, url.isFileURL, let data = await Self.readFile(at: url) {
      return data
    }
    if onlyFromCache {
      throw CocoaError(.fileReadNoSuchFile)
    }

    let data: Data
    switch origin {
    case let .url(url):
      data = try await Self.download(url, using: manager)
    case let .peerPhoto(userID, photoID, size):
      data = try await PeerPhotoDownload.data(userID: userID, photoID: photoID, size: size, priority: .userInitiated)
    }
    cache.storeToDisk(data, forKey: cacheKey)
    return data
  }

  /// Kingfisher writes to disk on one serial queue, after the request that stored the file has finished.
  /// Queuing a lookup behind those writes means a just-downloaded original is complete before it is read.
  @MainActor
  private static func waitForPendingDiskWrites(in cache: ImageCache) async {
    await withCheckedContinuation { continuation in
      cache.retrieveImageInDiskCache(forKey: "user-avatar:pending-writes", callbackQueue: .mainAsync) { _ in
        continuation.resume()
      }
    }
  }

  @concurrent
  private static func readFile(at url: URL) async -> Data? {
    guard let data = try? Data(contentsOf: url), !data.isEmpty else { return nil }
    return data
  }

  @MainActor
  private static func download(_ url: URL, using manager: KingfisherManager) async throws -> Data {
    try await withCheckedThrowingContinuation { continuation in
      let options = manager.defaultOptions + [.callbackQueue(.mainAsync)]
      manager.downloader.downloadImage(with: url, options: options) { result in
        switch result {
        case let .success(value) where !value.originalData.isEmpty:
          continuation.resume(returning: value.originalData)
        case .success:
          continuation.resume(throwing: CocoaError(.fileReadCorruptFile))
        case let .failure(error):
          continuation.resume(throwing: error)
        }
      }
    }
  }
}

/// Feeds Kingfisher a peer photo size from a native download. Kingfisher caches the bytes under
/// `cacheKey`, so a size downloads once per photo.
struct PeerPhotoImageDataProvider: ImageDataProvider, Sendable {
  let cacheKey: String
  let userID: Int64
  let photoID: Int64
  let size: ProfilePhotoSize

  func data(handler: @escaping (Result<Data, any Error>) -> Void) {
    let handler = UncheckedHandler(call: handler)
    let userID = userID, photoID = photoID, size = size
    Task {
      do {
        handler.call(.success(try await PeerPhotoDownload.data(userID: userID, photoID: photoID, size: size)))
      } catch {
        handler.call(.failure(error))
      }
    }
  }

  /// Kingfisher's handler predates Sendable; it is called once, from any thread.
  private struct UncheckedHandler: @unchecked Sendable {
    let call: (Result<Data, any Error>) -> Void
  }
}
