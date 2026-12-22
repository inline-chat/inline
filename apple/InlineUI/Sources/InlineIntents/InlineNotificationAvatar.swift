import Foundation

public enum InlineNotificationAvatar {
  public static let maximumBytes = 2 * 1_024 * 1_024

  public static func fallbackSource(
    hasProfilePhoto: Bool?, hasPhotoURL: Bool
  ) -> InlineMessageIntentDonation.UserAvatar.Source {
    hasProfilePhoto == false && !hasPhotoURL ? .noPhotoConfigured : .configuredPhotoUnavailable
  }

  /// A person's photo as the app exported it for the share sheet and suggestions.
  public struct Exported: Equatable, Sendable {
    public var url: URL
    /// It is the very photo the notification names, so there is nothing to download.
    public var isCurrent: Bool
  }

  /// Finds a person's exported photo. The app names the file after the photo's unique ID, and that
  /// ID is part of every URL the photo is served from. Drawn initials don't count as a photo.
  public static func exported(userID: String, photoURL: URL, in directory: URL) -> Exported? {
    let prefix = "user-\(userID)-v2-"
    let files = (try? FileManager.default.contentsOfDirectory(
      at: directory, includingPropertiesForKeys: [.contentModificationDateKey]
    )) ?? []
    let photos = files.filter { $0.lastPathComponent.hasPrefix(prefix) }
    let named = String(photoURL.absoluteString.unicodeScalars.map { isPlain($0) ? Character($0) : "-" })
    if let current = photos.first(where: { file in
      let identity = file.deletingPathExtension().lastPathComponent.dropFirst(prefix.count)
      return identity.count >= minimumIdentityLength && named.contains(identity)
    }) {
      return Exported(url: current, isCurrent: true)
    }
    let modified = { (file: URL) in
      (try? file.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast
    }
    return photos.max { modified($0) < modified($1) }.map { Exported(url: $0, isCurrent: false) }
  }

  /// Unique IDs have 24 characters; anything much shorter could be in a URL by chance.
  private static let minimumIdentityLength = 16

  /// The characters file names keep of an ID; the app writes "-" for the others.
  private static func isPlain(_ scalar: Unicode.Scalar) -> Bool { CharacterSet.alphanumerics.contains(scalar) }

  /// Consume incrementally so an oversized response never becomes a complete Data buffer.
  public static func data(from url: URL, session: URLSession = .shared) async -> Data? {
    guard url.scheme?.lowercased() == "https", url.host != nil else { return nil }
    do {
      let request = URLRequest(url: url, cachePolicy: .returnCacheDataElseLoad, timeoutInterval: 2)
      let (bytes, response) = try await session.bytes(for: request)
      defer { bytes.task.cancel() }
      guard let response = response as? HTTPURLResponse,
            response.statusCode == 200,
            response.url?.scheme?.lowercased() == "https",
            response.expectedContentLength <= Int64(maximumBytes)
      else { return nil }

      return try await withTaskCancellationHandler {
        var data = Data()
        for try await byte in bytes {
          try Task.checkCancellation()
          guard data.count < maximumBytes else { return nil }
          data.append(byte)
        }
        return data
      } onCancel: {
        bytes.task.cancel()
      }
    } catch {
      // Artwork is optional; notification text must still be delivered.
      return nil
    }
  }
}
