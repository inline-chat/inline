import Foundation

/// The files one share reads and makes, in one directory that goes away with the share. It also
/// notes the uploads the server hasn't finished: if iOS ends the extension, the next share drops
/// them, or they would count against the person's limit for a day.
struct ShareWorkspace: Sendable {
  /// Named "<process ID>-<UUID>", so a later share can tell whether this one is still open.
  let directory: URL
  /// Uploads of shares whose process is gone. This share has taken over their notes.
  let abandonedUploads: [Data]

  /// A process ID can be used again, so a folder this old is abandoned whoever has its ID now.
  private static let abandonedAfter: TimeInterval = 24 * 60 * 60
  private static let uploadPrefix = "upload-"

  init(
    root: URL = FileManager.default.temporaryDirectory.appendingPathComponent("InlineShare", isDirectory: true),
    processID: Int32 = getpid()
  ) throws {
    let files = FileManager.default
    let directory = root.appendingPathComponent("\(processID)-\(UUID().uuidString)", isDirectory: true)
    try files.createDirectory(at: directory, withIntermediateDirectories: true)
    self.directory = directory
    let others = try? files.contentsOfDirectory(at: root, includingPropertiesForKeys: [.contentModificationDateKey])
    for other in others ?? [] where other.lastPathComponent != directory.lastPathComponent && Self.isAbandoned(other) {
      for note in Self.uploadNotes(in: other) {
        try? files.moveItem(at: note, to: directory.appendingPathComponent(note.lastPathComponent))
      }
      try? files.removeItem(at: other)
    }
    abandonedUploads = Self.uploadNotes(in: directory).compactMap {
      Data(base64Encoded: $0.lastPathComponent.dropFirst(Self.uploadPrefix.count).replacingOccurrences(of: "_", with: "/"))
    }
  }

  private static func isAbandoned(_ directory: URL) -> Bool {
    let modified = try? directory.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate
    if let modified, Date().timeIntervalSince(modified) > abandonedAfter { return true }
    guard let id = directory.lastPathComponent.split(separator: "-").first.flatMap({ Int32($0) }), id > 0 else { return true }
    // Signal 0 only asks. Any other answer means the process exists.
    return kill(id, 0) == -1 && errno == ESRCH
  }

  // MARK: Uploads

  private static func uploadNotes(in directory: URL) -> [URL] {
    let files = (try? FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)) ?? []
    return files.filter { $0.lastPathComponent.hasPrefix(uploadPrefix) }
  }

  private func uploadNote(_ id: Data) -> URL {
    let name = id.base64EncodedString().replacingOccurrences(of: "/", with: "_")
    return directory.appendingPathComponent(Self.uploadPrefix + name)
  }

  func noteUpload(_ id: Data) { try? Data().write(to: uploadNote(id)) }

  func forgetUpload(_ id: Data) { try? FileManager.default.removeItem(at: uploadNote(id)) }

  // MARK: Files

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

  /// Removes everything but notes of uploads the server couldn't be told about, which the next
  /// share finds as abandoned.
  func remove() {
    let files = FileManager.default
    guard !Self.uploadNotes(in: directory).isEmpty else {
      try? files.removeItem(at: directory)
      return
    }
    let contents = (try? files.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)) ?? []
    for file in contents where !file.lastPathComponent.hasPrefix(Self.uploadPrefix) { try? files.removeItem(at: file) }
    try? files.moveItem(at: directory, to: directory.deletingLastPathComponent().appendingPathComponent("left-\(UUID().uuidString)"))
  }
}
