import Foundation

/// Copies for "Save As" and "Save to Downloads": the user's existing file is never lost to a failed copy.
public enum SavedFileCopy {
  /// Copies `source` to `destination`. A file already at `destination` is replaced only after the new copy is
  /// complete, so a failed copy leaves it as it was. Saving a file over itself does nothing.
  public static func copyReplacing(_ source: URL, to destination: URL) throws {
    let fileManager = FileManager.default
    if resolved(source) == resolved(destination) { return }
    guard fileManager.fileExists(atPath: destination.path) else {
      try fileManager.copyItem(at: source, to: destination)
      return
    }

    // Stage next to the destination (same volume), then swap it in.
    let staging = try fileManager.url(
      for: .itemReplacementDirectory,
      in: .userDomainMask,
      appropriateFor: destination,
      create: true
    )
    defer { try? fileManager.removeItem(at: staging) }
    let staged = staging.appendingPathComponent(destination.lastPathComponent)
    try fileManager.copyItem(at: source, to: staged)
    _ = try fileManager.replaceItemAt(destination, withItemAt: staged)
  }

  /// Whether two files hold the same bytes. Reads both in chunks, so a large file isn't loaded at once.
  public static func sameContents(_ first: URL, _ second: URL, chunkSize: Int = 1 << 20) -> Bool {
    do {
      let fileManager = FileManager.default
      let firstSize = try fileManager.attributesOfItem(atPath: first.path)[.size] as? UInt64
      let secondSize = try fileManager.attributesOfItem(atPath: second.path)[.size] as? UInt64
      guard let firstSize, firstSize == secondSize else { return false }
      if resolved(first) == resolved(second) { return true }

      let firstHandle = try FileHandle(forReadingFrom: first)
      defer { try? firstHandle.close() }
      let secondHandle = try FileHandle(forReadingFrom: second)
      defer { try? secondHandle.close() }

      while true {
        let firstChunk = try firstHandle.read(upToCount: chunkSize) ?? Data()
        let secondChunk = try secondHandle.read(upToCount: chunkSize) ?? Data()
        guard firstChunk == secondChunk else { return false }
        if firstChunk.isEmpty { return true }
      }
    } catch {
      return false
    }
  }

  private static func resolved(_ url: URL) -> URL {
    url.standardizedFileURL.resolvingSymlinksInPath()
  }
}
