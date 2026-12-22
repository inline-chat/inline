import Foundation

/// The files one share reads and makes, in one directory that goes away with the share.
struct ShareWorkspace: Sendable {
  let directory: URL

  /// Copies of shared videos can be hundreds of megabytes, and iOS may end the extension before it
  /// cleans up. Each share removes what earlier ones left; a share still open elsewhere is recent.
  private static let abandonedAfter: TimeInterval = 24 * 60 * 60

  init(root: URL = FileManager.default.temporaryDirectory.appendingPathComponent("InlineShare", isDirectory: true)) throws {
    let files = FileManager.default
    directory = root.appendingPathComponent(UUID().uuidString, isDirectory: true)
    try files.createDirectory(at: directory, withIntermediateDirectories: true)
    let others = try? files.contentsOfDirectory(at: root, includingPropertiesForKeys: [.contentModificationDateKey])
    for other in others ?? [] where other.lastPathComponent != directory.lastPathComponent {
      let modified = try? other.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate
      if let modified, Date().timeIntervalSince(modified) > Self.abandonedAfter { try? files.removeItem(at: other) }
    }
  }

  func newURL(name: String) -> URL {
    directory.appendingPathComponent("\(UUID().uuidString)_\(name)")
  }

  func copy(_ source: URL, name: String) throws -> URL {
    let destination = newURL(name: name)
    let isScoped = source.startAccessingSecurityScopedResource()
    defer { if isScoped { source.stopAccessingSecurityScopedResource() } }
    // A package, such as an old Keynote file, is a folder too.
    if (try? source.resourceValues(forKeys: [.isDirectoryKey]).isDirectory) == true { throw CocoaError(.fileReadUnknown) }
    do {
      try FileManager.default.copyItem(at: source, to: destination)
      return destination
    } catch {
      try? FileManager.default.removeItem(at: destination)
      throw error
    }
  }

  func write(_ data: Data, name: String) throws -> URL {
    let destination = newURL(name: name)
    try data.write(to: destination, options: .atomic)
    return destination
  }

  /// Takes over a file another part of the app made in the temporary directory.
  func adopt(_ source: URL, name: String) throws -> URL {
    let destination = newURL(name: name)
    try FileManager.default.moveItem(at: source, to: destination)
    return destination
  }

  func remove() {
    try? FileManager.default.removeItem(at: directory)
  }
}
