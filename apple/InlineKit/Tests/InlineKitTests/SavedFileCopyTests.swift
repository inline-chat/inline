import Foundation
import Testing
@testable import InlineKit

@Suite("Saving a copy of a file")
struct SavedFileCopyTests {
  private let directory: URL

  init() throws {
    directory = FileManager.default.temporaryDirectory
      .appendingPathComponent("SavedFileCopyTests-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
  }

  private func file(_ name: String, _ bytes: Data) throws -> URL {
    let url = directory.appendingPathComponent(name)
    try bytes.write(to: url)
    return url
  }

  @Test("copies to a new destination")
  func copiesToNewDestination() throws {
    let source = try file("source.txt", Data("new".utf8))
    let destination = directory.appendingPathComponent("saved.txt")

    try SavedFileCopy.copyReplacing(source, to: destination)

    #expect(try Data(contentsOf: destination) == Data("new".utf8))
  }

  @Test("replaces an existing file with the new bytes")
  func replacesExistingFile() throws {
    let source = try file("source.txt", Data("new".utf8))
    let destination = try file("saved.txt", Data("old".utf8))

    try SavedFileCopy.copyReplacing(source, to: destination)

    #expect(try Data(contentsOf: destination) == Data("new".utf8))
    #expect(try Data(contentsOf: source) == Data("new".utf8))
  }

  @Test("a failed copy leaves the existing file as it was")
  func failedCopyKeepsExistingFile() throws {
    let missing = directory.appendingPathComponent("gone.txt")
    let destination = try file("saved.txt", Data("keep me".utf8))

    #expect(throws: (any Error).self) {
      try SavedFileCopy.copyReplacing(missing, to: destination)
    }

    #expect(try Data(contentsOf: destination) == Data("keep me".utf8))
  }

  @Test("saving a file over itself keeps it")
  func savingOverItselfKeepsFile() throws {
    let source = try file("same.txt", Data("only copy".utf8))

    try SavedFileCopy.copyReplacing(source, to: directory.appendingPathComponent("./same.txt"))

    #expect(try Data(contentsOf: source) == Data("only copy".utf8))
  }

  @Test("same contents compares every byte, across chunks")
  func sameContentsComparesBytes() throws {
    var bytes = Data((0 ..< 10_000).map { UInt8(truncatingIfNeeded: $0) })
    let first = try file("first.bin", bytes)
    let equal = try file("equal.bin", bytes)
    bytes[bytes.count - 1] ^= 0xFF
    let lastByteDiffers = try file("last.bin", bytes)
    let shorter = try file("shorter.bin", bytes.prefix(9_999))

    // Same size and timestamp used to count as a match for large files.
    let date = Date(timeIntervalSince1970: 1_700_000_000)
    for url in [first, lastByteDiffers] {
      try FileManager.default.setAttributes([.modificationDate: date], ofItemAtPath: url.path)
    }

    #expect(SavedFileCopy.sameContents(first, equal, chunkSize: 1_024))
    #expect(!SavedFileCopy.sameContents(first, lastByteDiffers, chunkSize: 1_024))
    #expect(!SavedFileCopy.sameContents(first, shorter, chunkSize: 1_024))
    #expect(!SavedFileCopy.sameContents(first, directory.appendingPathComponent("missing.bin")))
  }
}
