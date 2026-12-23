import Auth
import Foundation
import InlineProtocol

/// Sticker files on this device. A sticker's file never changes, so it is fetched once and kept by
/// the sticker's ID.
public enum StickerFiles {
  /// The most kept; the ones not shown for longest go first.
  static let maximumBytes = 200_000_000

  /// The sticker's file, or its still picture, fetched first when it isn't here.
  @concurrent
  public static func data(
    for sticker: InlineProtocol.Sticker, still: Bool = false, priority: NativeDownloadPriority = .visible,
    auth: AuthHandle = Auth.shared.handle
  ) async throws -> Data {
    let folder = try folder()
    let name = still ? "\(sticker.id)_still" : "\(sticker.id)"
    let size = still ? 0 : Int(sticker.size)
    let file = folder.appendingPathComponent(name)
    if let data = try? Data(contentsOf: file), isWhole(data, size) {
      // Its place in line for `trim`.
      try? FileManager.default.setAttributes([.modificationDate: Date()], ofItemAtPath: file.path)
      return data
    }

    let transport = try NativeMessageFileDownload(auth: auth)
    let accountToken = transport.accountToken
    let fetched = folder.appendingPathComponent("\(name).\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: fetched) }
    let result = try await NativeDownloadManager.shared.download(.init(
      accountID: accountToken.userID,
      fileUniqueID: "sticker_\(name)",
      sticker: .with { $0.stickerID = sticker.id; $0.still = still },
      destination: fetched,
      maximumByteCount: 10_000_000,
      accountToken: accountToken,
      validateAccount: { try auth.validateAccountMutation(accountToken) },
      priority: priority,
      transport: transport
    ))
    let data = try Data(contentsOf: result)
    guard isWhole(data, size) else { throw NativeFileDownloadError.integrity }
    // Several views may finish the same fetch; the file is the same for all of them.
    try data.write(to: file, options: .atomic)
    return data
  }

  /// `size` is 0 when it isn't known.
  private static func isWhole(_ data: Data, _ size: Int) -> Bool {
    !data.isEmpty && (size == 0 || data.count == size)
  }

  /// Under the app's own name: the Mac app from our site has no sandbox, so other apps use the same caches folder.
  static func folder() throws -> URL {
    let folder = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
      .appendingPathComponent(Bundle.main.bundleIdentifier ?? "chat.inline", isDirectory: true)
      .appendingPathComponent("Stickers", isDirectory: true)
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    return folder
  }

  static func removeAll() {
    if let folder = try? folder() { try? FileManager.default.removeItem(at: folder) }
  }

  /// Keeps the cache under its limit.
  @concurrent
  static func trim() async {
    if let folder = try? folder() { trim(folder, to: maximumBytes) }
  }

  static func trim(_ folder: URL, to limit: Int) {
    let keys: Set<URLResourceKey> = [.fileSizeKey, .contentModificationDateKey]
    let files = (try? FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: Array(keys))) ?? []
    var kept = 0
    let byAge = files.compactMap { file in
      (try? file.resourceValues(forKeys: keys)).map { (file, $0.fileSize ?? 0, $0.contentModificationDate ?? .distantPast) }
    }.sorted { $0.2 > $1.2 }
    for (file, size, _) in byAge {
      kept += size
      if kept > limit { try? FileManager.default.removeItem(at: file) }
    }
  }
}

public extension FileCache {
  /// The still picture of a message's pack sticker, to copy or save. The sticker itself is shown from another file.
  func stickerStill(of message: FullMessage) async -> URL? {
    guard message.message.sticker != nil, let photo = message.photoInfo else { return nil }
    if let localPath = photo.bestPhotoSize()?.localPath {
      let url = FileCache.getUrl(for: .photos, localPath: localPath)
      if FileManager.default.fileExists(atPath: url.path) { return url }
    }
    return await downloadAndWait(photo: photo, reloadMessageOnFinish: message.message)
  }
}
