import Auth
import Foundation
import GRDB
import InlineProtocol

/// GIFs' videos on this device. A GIF's video never changes, so it is fetched once and kept by the GIF's ID.
public enum GifFiles {
  /// The most kept; the ones not shown for longest go first.
  static let maximumBytes = 200_000_000

  /// Its file, when it is here.
  public static func cached(_ gifID: Int64) -> URL? { (try? path(gifID))?.usedCacheFile }

  /// Its file, fetched first when it isn't here.
  @concurrent
  public static func file(
    for gif: Gif, priority: NativeDownloadPriority = .visible, auth: AuthHandle = Auth.shared.handle,
    database: AppDatabase = .shared
  ) async throws -> URL {
    if let file = cached(gif.id) { return file }
    let file = try path(gif.id)
    let fetched = file.deletingLastPathComponent().appendingPathComponent("\(gif.id).\(UUID().uuidString).mp4")
    defer { try? FileManager.default.removeItem(at: fetched) }

    // A message may have brought the same video here.
    let videoID = gif.video.id
    let known = try? await database.reader.read { db in
      try Video.filter(Video.Columns.videoId == videoID).fetchOne(db)?.localPath
    }
    if let known, FileHelpers.isPlainCacheName(known),
       (try? FileManager.default.copyItem(at: folderOfVideos.appendingPathComponent(known), to: fetched)) != nil
    {
      return try keep(fetched, as: file)
    }

    let transport = try NativeMessageFileDownload(auth: auth)
    let accountToken = transport.accountToken
    let result = try await NativeDownloadManager.shared.download(.init(
      accountID: accountToken.userID,
      fileUniqueID: "gif_\(gif.id)",
      gif: .with { $0.gifID = gif.id },
      destination: fetched,
      maximumByteCount: 100_000_000,
      accountToken: accountToken,
      validateAccount: { try auth.validateAccountMutation(accountToken) },
      priority: priority,
      transport: transport
    ))
    return try keep(result, as: file)
  }

  /// Several views may finish the same fetch; the file is the same for all of them.
  private static func keep(_ fetched: URL, as file: URL) throws -> URL {
    if !FileManager.default.fileExists(atPath: file.path) {
      do { try FileManager.default.moveItem(at: fetched, to: file) } catch {
        guard FileManager.default.fileExists(atPath: file.path) else { throw error }
      }
    }
    // One copied from a chat's video is as old as that.
    return file.usedCacheFile ?? file
  }

  /// A copy of a GIF that is here, among the chats' videos. Its name there.
  static func copyForMessage(_ gifID: Int64) -> String? {
    guard let file = cached(gifID) else { return nil }
    let name = "\(UUID().uuidString).mp4"
    let copied: Void? = try? FileManager.default.copyItem(at: file, to: folderOfVideos.appendingPathComponent(name))
    return copied.map { name }
  }

  private static var folderOfVideos: URL { FileHelpers.getLocalCacheDirectory(for: .videos) }

  private static func path(_ gifID: Int64) throws -> URL { try folder().appendingPathComponent("\(gifID).mp4") }

  static func folder() throws -> URL { try .cache("GIFs") }

  static func removeAll() {
    if let folder = try? folder() { try? FileManager.default.removeItem(at: folder) }
  }

  @concurrent
  static func trim() async {
    if let folder = try? folder() { StickerFiles.trim(folder, to: maximumBytes) }
  }
}

extension Gif {
  /// Stores its video, for a message to show. When the file is here already, the message plays it at once.
  func saveVideo(_ db: Database) throws {
    let video = try withStoredAddresses(db)
    let still = video.hasPhoto ? try Photo.savePhotoFromProtocol(db, photo: video.photo) : nil
    var stored = try Video.updateFromProtocol(db, protoVideo: video, thumbnailPhotoId: still?.id)
    if stored.localPath == nil, let name = GifFiles.copyForMessage(id) {
      stored.localPath = name
      try stored.update(db)
    }
  }

  /// Its video, with the addresses of its files that a message brought here. A GIF comes without them, and other
  /// messages with the same video still load by them.
  private func withStoredAddresses(_ db: Database) throws -> InlineProtocol.Video {
    var video = video
    if !video.hasCdnURL, let known = try Video.filter(Video.Columns.videoId == video.id).fetchOne(db)?.cdnUrl {
      video.cdnURL = known
    }
    if video.hasPhoto, let photo = try Photo.filter(Column("photoId") == video.photo.id).fetchOne(db) {
      let known = try PhotoSize.filter(Column("photoId") == photo.id).fetchAll(db)
      for index in video.photo.sizes.indices where !video.photo.sizes[index].hasCdnURL {
        let type = video.photo.sizes[index].type
        if let address = known.first(where: { $0.type == type })?.cdnUrl { video.photo.sizes[index].cdnURL = address }
      }
    }
    return video
  }
}
