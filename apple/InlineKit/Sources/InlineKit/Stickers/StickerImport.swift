import Foundation
import ImageIO
import InlineProtocol
import UniformTypeIdentifiers
import ZIPFoundation

/// A sticker file the user chose, before it is uploaded.
public struct StickerImportFile: Identifiable, Equatable, Sendable {
  public let id: UUID
  /// With the extension the server reads its kind from.
  public let name: String
  public let data: Data
  public let format: InlineProtocol.StickerFormat

  init(name: String, data: Data, format: InlineProtocol.StickerFormat) {
    id = UUID()
    self.name = name
    self.data = data
    self.format = format
  }

  /// Pictures, `.tgs` and `.webm`. Nil for anything else. Kinds the server doesn't take, such as HEIC
  /// photos, become PNG here.
  public init?(name: String, data: Data) {
    guard !data.isEmpty, data.count <= Self.maximumBytes else { return nil }
    let stem = (name as NSString).deletingPathExtension
    if data.starts(with: [0x1F, 0x8B]) {
      self.init(name: "\(stem).tgs", data: data, format: .lottie)
      return
    }
    if data.starts(with: [0x1A, 0x45, 0xDF, 0xA3]) {
      self.init(name: "\(stem).webm", data: data, format: .webm)
      return
    }
    guard let source = CGImageSourceCreateWithData(data as CFData, nil), CGImageSourceGetCount(source) > 0,
          let type = CGImageSourceGetType(source).flatMap({ UTType($0 as String) })
    else { return nil }
    let isAnimated = CGImageSourceGetCount(source) > 1
    if [UTType.webP, .png, .jpeg, .gif].contains(type) {
      let fileExtension = type == .webP ? "webp" : type == .png ? "png" : type == .jpeg ? "jpg" : "gif"
      self.init(name: "\(stem).\(fileExtension)", data: data, format: isAnimated ? .animatedWebp : .still)
      return
    }
    let png = NSMutableData()
    guard let picture = CGImageSourceCreateThumbnailAtIndex(source, 0, [
      kCGImageSourceCreateThumbnailFromImageAlways: true,
      kCGImageSourceCreateThumbnailWithTransform: true,
      kCGImageSourceThumbnailMaxPixelSize: 1024,
    ] as CFDictionary),
      let destination = CGImageDestinationCreateWithData(png, UTType.png.identifier as CFString, 1, nil)
    else { return nil }
    CGImageDestinationAddImage(destination, picture, nil)
    guard CGImageDestinationFinalize(destination) else { return nil }
    self.init(name: "\(stem).png", data: png as Data, format: .still)
  }

  /// The server's limit for one sticker's source file.
  static let maximumBytes = 10_000_000
}

/// Reads the files someone picked for a pack: stickers, or archives of them (`.zip`, and the
/// `.wastickers` files WhatsApp sticker makers share).
public struct StickerImport: Sendable {
  public var files: [StickerImportFile] = []
  /// The title an archive carries.
  public var title: String?
  /// How many files couldn't be used.
  public var skipped = 0

  public static let maximumFiles = 120

  public static var contentTypes: [UTType] {
    [.image, .webP, .zip] + ["tgs", "webm", "wastickers"].compactMap { UTType(filenameExtension: $0) }
  }

  @concurrent
  public static func read(name: String, _ data: Data) async -> StickerImportFile? { StickerImportFile(name: name, data: data) }

  @concurrent
  public static func read(_ urls: [URL]) async -> StickerImport {
    var result = StickerImport()
    for url in urls {
      let isScoped = url.startAccessingSecurityScopedResource()
      defer { if isScoped { url.stopAccessingSecurityScopedResource() } }
      if ["zip", "wastickers"].contains(url.pathExtension.lowercased()) {
        result.readArchive(url)
      } else if let size = try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize, size <= StickerImportFile.maximumBytes,
                let data = try? Data(contentsOf: url) {
        result.add(name: url.lastPathComponent, data: data)
      } else {
        result.skipped += 1
      }
    }
    return result
  }

  private mutating func add(name: String, data: Data) {
    if files.count < Self.maximumFiles, let file = StickerImportFile(name: name, data: data) {
      files.append(file)
    } else {
      skipped += 1
    }
  }

  private mutating func readArchive(_ url: URL) {
    guard let archive = try? Archive(url: url, accessMode: .read, pathEncoding: nil) else {
      skipped += 1
      return
    }
    let entries = archive.lazy.filter { $0.type == .file }.prefix(500).sorted {
      $0.path.localizedStandardCompare($1.path) == .orderedAscending
    }
    for entry in entries {
      let name = (entry.path as NSString).lastPathComponent
      // What Finder adds, the pack's own icon, which is one of its stickers made smaller, and the small
      // pictures a Telegram export has beside its stickers.
      guard !name.hasPrefix("."), !entry.path.hasPrefix("__MACOSX/"), !name.lowercased().hasPrefix("tray"),
            !name.contains("_thumb.")
      else { continue }
      guard let data = Self.contents(of: entry, in: archive) else {
        skipped += 1
        continue
      }
      switch name.lowercased() {
      case "title.txt":
        let text = String(decoding: data.prefix(200), as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
        if !text.isEmpty { title = String(text.prefix(64)) }
      case let name where name.hasSuffix(".txt") || name.hasSuffix(".json"):
        continue
      default:
        add(name: name, data: data)
      }
    }
  }

  /// An entry's bytes. Counted as they come out, since an archive can claim any size.
  private static func contents(of entry: Entry, in archive: Archive) -> Data? {
    struct TooLarge: Error {}
    var data = Data()
    do {
      _ = try archive.extract(entry) { chunk in
        data.append(chunk)
        if data.count > StickerImportFile.maximumBytes { throw TooLarge() }
      }
    } catch { return nil }
    return data
  }
}

public extension StickerLibraryStore {
  /// Uploads files for a pack, and gives each one's document ID as it is done.
  nonisolated func upload(
    _ files: [StickerImportFile], uploaded: @escaping @MainActor @Sendable (StickerImportFile.ID, Int64) -> Void
  ) async throws {
    var next = 0
    try await withThrowingTaskGroup(of: (StickerImportFile.ID, Int64).self) { group in
      func start() {
        guard next < files.count else { return }
        let file = files[next]
        next += 1
        group.addTask { try await (file.id, Self.upload(file)) }
      }
      for _ in 0 ..< 3 { start() }
      while let (file, document) = try await group.next() {
        await uploaded(file, document)
        start()
      }
    }
  }

  private nonisolated static func upload(_ file: StickerImportFile) async throws -> Int64 {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(file.id.uuidString, isDirectory: true)
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: folder) }
    let url = folder.appendingPathComponent(file.name)
    try file.data.write(to: url)
    let document = try FileCache.saveDocument(url: url)
    let localID = try await FileUploader.shared.uploadDocument(documentInfo: document)
    guard let id = try await FileUploader.shared.waitForUpload(documentLocalId: localID)?.documentId else {
      throw FileUploadError.failedToUpload
    }
    return id
  }
}
