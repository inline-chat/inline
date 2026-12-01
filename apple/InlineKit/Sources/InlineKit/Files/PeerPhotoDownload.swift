import Auth
import Foundation
import InlineProtocol

/// The square sizes the server keeps for a profile photo. A size the photo lacks resolves on the
/// server to the largest one below it, so every request returns bytes.
public enum ProfilePhotoSize: String, CaseIterable, Sendable {
  /// 160 px: lists, messages, sidebar and menus.
  case small = "a"
  /// 320 px: chat info and profile headers.
  case medium = "c"
  /// 800 px: the viewer and the editor.
  case large = "d"
  /// The original.
  case original = "f"

  public var side: CGFloat? {
    switch self {
    case .small: 160
    case .medium: 320
    case .large: 800
    case .original: nil
    }
  }

  /// A size may draw slightly upscaled before the next one is worth fetching, as message photos do.
  static let upscaleTolerance: CGFloat = 1.08

  /// The smallest size that fills a square `pixels` wide; nil `pixels` means the original.
  public static func fitting(pixels: CGFloat?) -> Self {
    guard let pixels, pixels > 0 else { return .original }
    return allCases.first { size in
      guard let side = size.side else { return true }
      return pixels <= side * upscaleTolerance
    } ?? .original
  }
}

/// Downloads a size of a user's current photo natively, addressed by (user, photo ID, size), on
/// the shared download owner so avatars take part slots by priority like any other file.
public enum PeerPhotoDownload {
  /// Downloads and returns the size's bytes. Throws once the photo is no longer the user's current
  /// one (the server answers it as inaccessible).
  public static func data(
    userID: Int64,
    photoID: Int64,
    size: ProfilePhotoSize,
    priority: NativeDownloadPriority = .visible,
    auth: AuthHandle = Auth.shared.handle
  ) async throws -> Data {
    let transport = try NativeMessageFileDownload(auth: auth)
    let accountToken = transport.accountToken
    var location = FilePeerPhotoLocation()
    location.peerID = .with { $0.user = .with { $0.userID = userID } }
    location.photoID = photoID
    location.size = size.rawValue

    let directory = try downloadDirectory()
    let destination = directory.appendingPathComponent("\(photoID)_\(size.rawValue)_\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: destination) }
    let file = try await NativeDownloadManager.shared.download(.init(
      accountID: accountToken.userID,
      fileUniqueID: localKey(photoID: photoID, size: size),
      peerPhoto: location,
      destination: destination,
      // Originals are capped well below this at upload.
      maximumByteCount: 50_000_000,
      accountToken: accountToken,
      validateAccount: { try auth.validateAccountMutation(accountToken) },
      priority: priority,
      transport: transport
    ))
    return try Data(contentsOf: file)
  }

  /// The download owner's key for a size: stable per photo and size, valid as a file ID.
  static func localKey(photoID: Int64, size: ProfilePhotoSize) -> String {
    "peer-photo_\(photoID)_\(size.rawValue)"
  }

  private static func downloadDirectory() throws -> URL {
    let directory = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
      .appendingPathComponent("PeerPhotoDownloads", isDirectory: true)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    return directory
  }
}
