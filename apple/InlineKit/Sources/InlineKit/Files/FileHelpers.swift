import Foundation
import InlineConfig
import Logger
import UniformTypeIdentifiers

public enum FileLocalCacheDirectory: Sendable {
  case photos
  case videos
  case documents
  case voices
}

public enum FileHelpers {
  /// A single POSIX filename in the local Apple cache. A backslash is a literal character here.
  static func isPlainCacheName(_ name: String) -> Bool {
    !name.isEmpty && name != "." && name != ".." && !name.contains("/") && !name.contains("\0")
  }

  /// Most bytes one path component may take on APFS and HFS+.
  static let maxFileNameBytes = 255

  /// `prefix + name` as one path component that fits `maxBytes`, shortening the end of the name's
  /// stem and keeping its extension. Cuts fall between characters, never inside one. Bytes are
  /// counted decomposed (NFD), the longest form the file system may store, so a name that fits
  /// here fits on disk. Only the on-disk name changes; callers keep the original for display.
  /// Without a prefix the result is never empty: when no stem character fits beside the extension,
  /// the extension is shortened instead.
  static func fittingFileName(_ name: String, prefix: String = "", maxBytes: Int = maxFileNameBytes) -> String {
    func bytes(_ text: some StringProtocol) -> Int {
      String(text).decomposedStringWithCanonicalMapping.utf8.count
    }
    func leading(_ text: String, within budget: Int) -> String {
      var budget = budget
      var kept = ""
      for character in text {
        let size = bytes(String(character))
        guard size <= budget else { break }
        kept.append(character)
        budget -= size
      }
      return kept
    }
    if bytes(prefix) + bytes(name) <= maxBytes { return prefix + name }

    let ext = (name as NSString).pathExtension
    var stem = name
    var suffix = ""
    // Keep the extension only when it leaves room for part of the stem.
    if !ext.isEmpty, bytes(prefix) + bytes(ext) + 1 < maxBytes {
      stem = (name as NSString).deletingPathExtension
      suffix = "." + ext
    }

    var kept = leading(stem, within: maxBytes - bytes(prefix) - bytes(suffix))
    if kept.isEmpty, prefix.isEmpty {
      // No stem character fits beside the extension. Keep the stem's first character (or "file"
      // when even that is too big) and shorten the extension to what is left.
      let first = stem.first.map(String.init) ?? ""
      kept = !first.isEmpty && bytes(first) <= maxBytes ? first : "file"
      suffix = leading(suffix, within: maxBytes - bytes(kept))
      if suffix == "." { suffix = "" }
    }
    return prefix + kept + suffix
  }

  public static func getToBeUploadedDirectory() -> URL {
    let fileManager = FileManager.default
    let paths = FileManager.default.urls(
      for: .applicationSupportDirectory,
      in: .userDomainMask
    )
    let applicationSupportDirectory = paths[0]

    let subdirectoryPath = applicationSupportDirectory.appendingPathComponent("UploadCache", isDirectory: true)

    // Create the directory if it doesn't exist
    if !fileManager.fileExists(atPath: subdirectoryPath.path) {
      do {
        try fileManager.createDirectory(
          at: subdirectoryPath,
          withIntermediateDirectories: true,
          attributes: nil
        )
      } catch {
        Log.shared.error("Error creating directory: \(error.localizedDescription)")
        // Fall back to documents directory if creation fails
        return applicationSupportDirectory
      }
    }

    return subdirectoryPath
  }

  public static func getDocumentsDirectory() -> URL {
    let paths = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)
    return paths[0]
  }

  public static func getApplicationSupportDirectory() -> URL {
    let paths = FileManager.default.urls(
      for: .applicationSupportDirectory,
      in: .userDomainMask
    )
    return paths[0]
  }

  /// Returns a bundle-scoped location for small, private application state.
  ///
  /// Existing releases stored some state files in the user's Documents directory.
  /// The first lookup moves that legacy file into Application Support when possible.
  public static func getApplicationStateFileURL(named fileName: String) -> URL {
    let fileManager = FileManager.default
    let applicationSupportDirectory = getApplicationSupportDirectory()
    let stateDirectory = applicationStateDirectory(
      applicationSupportDirectory: applicationSupportDirectory,
      bundleIdentifier: Bundle.main.bundleIdentifier
    )

    do {
      try fileManager.createDirectory(
        at: stateDirectory,
        withIntermediateDirectories: true,
        attributes: nil
      )
    } catch {
      let nsError = error as NSError
      Log.shared.error(
        "Failed to create application state directory (\(nsError.domain):\(nsError.code))"
      )
    }

    let destinationURL = stateDirectory.appendingPathComponent(fileName)
    let legacyURL = getDocumentsDirectory().appendingPathComponent(fileName)

    do {
      try moveLegacyStateFile(
        from: legacyURL,
        to: destinationURL,
        fileManager: fileManager
      )
    } catch {
      let nsError = error as NSError
      Log.shared.error(
        "Failed to migrate legacy application state file (\(nsError.domain):\(nsError.code))"
      )
    }

    return destinationURL
  }

  static func applicationStateDirectory(
    applicationSupportDirectory: URL,
    bundleIdentifier: String?
  ) -> URL {
    applicationSupportDirectory
      .appendingPathComponent(bundleIdentifier ?? "chat.inline", isDirectory: true)
      .appendingPathComponent("State", isDirectory: true)
  }

  static func moveLegacyStateFile(
    from legacyURL: URL,
    to destinationURL: URL,
    fileManager: FileManager
  ) throws {
    guard !fileManager.fileExists(atPath: destinationURL.path),
          fileManager.fileExists(atPath: legacyURL.path)
    else { return }

    try fileManager.moveItem(at: legacyURL, to: destinationURL)
  }

  // For truly temporary files
  public static func getTrueTemporaryDirectory() -> URL {
    FileManager.default.temporaryDirectory
  }

  static func cacheFolderName(for directory: FileLocalCacheDirectory) -> String {
    switch directory {
      case .photos: "Photos"
      case .videos: "Videos"
      case .documents: "Documents"
      case .voices: "Voices"
    }
  }

  /// Root that holds the media cache folders.
  ///
  /// macOS scopes it by bundle and profile. The Direct build is not sandboxed, so an
  /// unscoped `Application Support/Photos` is shared with every other app and with
  /// other Inline profiles, and clearing the cache would delete their files.
  /// iOS keeps the original location: its container is private and single-profile.
  static func mediaCacheRoot(
    applicationSupportDirectory: URL,
    bundleIdentifier: String?,
    userProfile: String?
  ) -> URL {
    #if os(macOS)
    let appRoot = applicationSupportDirectory.appendingPathComponent(bundleIdentifier ?? "chat.inline", isDirectory: true)
    // Previously both databases used Media/default. Preserve that directory for recovery.
    guard let userProfile, !userProfile.isEmpty else {
      return appRoot.appendingPathComponent("ProfileMedia/unnamed", isDirectory: true)
    }
    if userProfile.caseInsensitiveCompare("default") == .orderedSame {
      return appRoot.appendingPathComponent("ProfileMedia/named", isDirectory: true)
        .appendingPathComponent(userProfile, isDirectory: true)
    }
    return appRoot.appendingPathComponent("Media", isDirectory: true)
      .appendingPathComponent(userProfile, isDirectory: true)
    #else
    return applicationSupportDirectory
    #endif
  }

  static func mediaCacheRoot() -> URL {
    mediaCacheRoot(
      applicationSupportDirectory: getApplicationSupportDirectory(),
      bundleIdentifier: Bundle.main.bundleIdentifier,
      userProfile: ProjectConfig.userProfile
    )
  }

  /// Media type folder inside the media cache root.
  public static func getLocalCacheDirectory(
    for directory: FileLocalCacheDirectory,
    createIfNeeded: Bool = true
  ) -> URL {
    let documentsDirectory = mediaCacheRoot()
    let fileManager = FileManager.default

    let subdirectoryPath = documentsDirectory.appendingPathComponent(
      cacheFolderName(for: directory),
      isDirectory: true
    )

    guard createIfNeeded else { return subdirectoryPath }

    // Create the directory if it doesn't exist
    if !fileManager.fileExists(atPath: subdirectoryPath.path) {
      do {
        try fileManager.createDirectory(
          at: subdirectoryPath,
          withIntermediateDirectories: true,
          attributes: nil
        )
      } catch {
        Log.shared.error("Error creating directory:", error: error)
        // Fall back to documents directory if creation fails
        return documentsDirectory
      }
    }

    return subdirectoryPath
  }

  public static func getFileSize(at fileURL: URL) -> Int {
    let fileManager = FileManager.default

    // Check if file exists
    guard fileManager.fileExists(atPath: fileURL.path) else {
      Log.shared.error("File does not exist at path: \(fileURL.path)")
      return 0
    }

    do {
      // Get file attributes
      let attributes = try fileManager.attributesOfItem(atPath: fileURL.path)

      // Get file size in bytes
      guard let fileSize = attributes[.size] as? Int else {
        Log.shared.error("Could not get file size")
        return 0
      }

      return fileSize
    } catch {
      Log.shared.error("Error getting file size: \(error.localizedDescription)")
      return 0
    }
  }

  /// Formats a file size in bytes to a human-readable string
  /// - Parameter bytes: The file size in bytes
  /// - Returns: A formatted string representing the file size (e.g., "1.5 MB")
  public static func formatFileSize(_ bytes: UInt64) -> String {
    let byteCountFormatter = ByteCountFormatter()
    byteCountFormatter.allowedUnits = [.useBytes, .useKB, .useMB, .useGB]
    byteCountFormatter.countStyle = .file
    byteCountFormatter.allowsNonnumericFormatting = false
    return byteCountFormatter.string(fromByteCount: Int64(bytes))
  }

  public static func getMimeType(for url: URL) -> String {
    // Try to get the file extension
    let fileExtension = url.pathExtension.lowercased()

    // Check if we have a file URL with a path on disk
    if url.isFileURL, let uti = UTType(filenameExtension: fileExtension) {
      // Get MIME type from the UTType
      return uti.preferredMIMEType ?? "application/octet-stream"
    }

    // For non-file URLs or if UTType doesn't work, use a dictionary of common MIME types
    let mimeTypes = [
      "html": "text/html",
      "htm": "text/html",
      "css": "text/css",
      "js": "text/javascript",
      "txt": "text/plain",
      "pdf": "application/pdf",
      "jpg": "image/jpeg",
      "jpeg": "image/jpeg",
      "png": "image/png",
      "gif": "image/gif",
      "svg": "image/svg+xml",
      "xml": "application/xml",
      "json": "application/json",
      "zip": "application/zip",
      "mp3": "audio/mpeg",
      "mp4": "video/mp4",
      "mov": "video/quicktime",
      "doc": "application/msword",
      "docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      "xls": "application/vnd.ms-excel",
      "xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "ppt": "application/vnd.ms-powerpoint",
      "pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation"
    ]

    return mimeTypes[fileExtension] ?? "application/octet-stream"
  }
}
