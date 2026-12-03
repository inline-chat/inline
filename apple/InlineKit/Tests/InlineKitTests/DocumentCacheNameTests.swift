import Foundation
import GRDB
import Testing
@testable import InlineKit

@Suite struct DocumentCacheNameTests {
  @Test func incomingDocumentsUseIndependentFlatNames() throws {
    for displayName in ["meeting notes.pdf", "folder/notes.pdf", #"folder\notes.pdf"#, "report", "notes.📝"] {
      let document = Document(documentId: 17, date: Date(), fileName: displayName)
      let name = document.newDownloadCacheName()
      let url = URL(fileURLWithPath: "/cache").appendingPathComponent(name)
      #expect(url.deletingLastPathComponent().path == "/cache")
      #expect(UUID(uuidString: url.deletingPathExtension().lastPathComponent) != nil)
      #expect(url.pathExtension == (displayName == "meeting notes.pdf" ? "pdf" : ""))
      #expect(name != document.newDownloadCacheName())
      #expect(document.fileName == displayName)
    }
  }

  @Test func legacyAppleFilenameRemainsReadableAndGetsAPortableUploadName() throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: false)
    defer { try? FileManager.default.removeItem(at: root) }
    let fileName = #"week 1\notes.pdf"#
    let localPath = UUID().uuidString + "-" + fileName
    let bytes = Data("saved document".utf8)
    try bytes.write(to: root.appendingPathComponent(localPath))
    let database = AppDatabase.empty()
    let stored = try database.dbWriter.write { db in
      try Document(documentId: 17, date: Date(), fileName: fileName, localPath: localPath).insertAndFetch(db)
    }
    let draft = try JSONDecoder().decode(Document.self, from: JSONEncoder().encode(stored))
    let restoredPath = try #require(draft.localPath)
    let restoredURL = root.appendingPathComponent(restoredPath)
    #expect(restoredURL.deletingLastPathComponent().standardizedFileURL == root.standardizedFileURL)
    #expect(try Data(contentsOf: restoredURL) == bytes)
    #expect(draft.fileName == fileName)
    let upload = NativeMediaUploadRequest(
      logicalID: "draft", fileURL: restoredURL, fileName: try #require(draft.fileName),
      mimeType: "application/pdf", kind: .document
    )
    #expect(upload.fileName == "week 1_notes.pdf")
    #expect(upload.fileURL == restoredURL)
  }

  @Test func persistedDocumentPathsMustBeSingleFileNames() throws {
    let database = AppDatabase.empty()
    try database.dbWriter.write { db in
      for (index, path) in ["old_report.pdf", "folder/report.pdf", ".", ""].enumerated() {
        let document = Document(documentId: Int64(index + 1), date: Date(), localPath: path)
        let stored = try document.insertAndFetch(db)
        let draft = try JSONDecoder().decode(Document.self, from: JSONEncoder().encode(document))
        let expected = index == 0 ? path : nil
        #expect(stored.localPath == expected)
        #expect(draft.localPath == expected)
      }
    }
  }

  // MARK: - Long names fit the 255-byte path component limit

  private static let prefix = UUID().uuidString + "-"

  private static func diskBytes(_ name: String) -> Int {
    name.decomposedStringWithCanonicalMapping.utf8.count
  }

  /// Creates the file for real, so the file system confirms the name is accepted.
  private static func expectWritable(_ name: String) throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: false)
    defer { try? FileManager.default.removeItem(at: root) }
    let url = root.appendingPathComponent(name)
    try Data("x".utf8).write(to: url)
    #expect(FileManager.default.fileExists(atPath: url.path))
  }

  @Test func longAsciiNameIsShortenedAndKeepsItsExtension() throws {
    let fileName = String(repeating: "a", count: 246) + ".pdf"
    #expect(fileName.utf8.count == 250)
    let name = FileHelpers.fittingFileName(fileName, prefix: Self.prefix)
    #expect(name.utf8.count == 255)
    #expect(name.hasPrefix(Self.prefix))
    #expect(name.hasSuffix("aaa.pdf"))
    try Self.expectWritable(name)
  }

  @Test func longMultiByteNameIsCutBetweenCharacters() throws {
    let emoji = "👩‍👩‍👧‍👦" // one grapheme, 25 bytes
    for fileName in [
      String(repeating: emoji, count: 12) + ".png",
      String(repeating: "会議資料", count: 30) + ".docx",
      String(repeating: "회의록", count: 40) + ".txt", // 3 bytes composed, 6 decomposed
      String(repeating: "é", count: 200) + ".md",
    ] {
      let name = FileHelpers.fittingFileName(fileName, prefix: Self.prefix)
      #expect(Self.diskBytes(name) <= 255)
      #expect(name.hasPrefix(Self.prefix))
      #expect((name as NSString).pathExtension == (fileName as NSString).pathExtension)
      let stem = (String(name.dropFirst(Self.prefix.count)) as NSString).deletingPathExtension
      #expect(!stem.isEmpty)
      #expect(fileName.hasPrefix(stem))
      if fileName.hasPrefix(emoji) {
        #expect(stem.count == stem.utf8.count / emoji.utf8.count)
      }
      try Self.expectWritable(name)
    }
  }

  @Test func longExtensionIsCutInsteadOfTheWholeStem() throws {
    let fileName = "report." + String(repeating: "x", count: 300)
    let name = FileHelpers.fittingFileName(fileName, prefix: Self.prefix)
    #expect(name.utf8.count == 255)
    #expect(name.hasPrefix(Self.prefix + "report.xxx"))
    try Self.expectWritable(name)
  }

  @Test func emojiStemWithAVeryLongExtensionStaysInsideTheBudget() throws {
    let emoji = "👩‍👩‍👧‍👦" // one grapheme, 25 bytes
    let fileName = emoji + "." + String(repeating: "x", count: 252)
    let name = FileHelpers.fittingFileName(fileName)
    #expect(Self.diskBytes(name) <= 255)
    #expect(name.hasPrefix(emoji + ".xxx"))
    try Self.expectWritable(name)
  }

  @Test func awkwardNamesNeverExceedTheBudgetOrComeBackEmpty() throws {
    let emoji = "👩‍👩‍👧‍👦"
    let zalgo = "e" + String(repeating: "\u{0301}", count: 300) // one grapheme, 601 bytes
    var names: [String] = []
    for extensionLength in [1, 200, 229, 230, 231, 250, 252, 253, 254, 255, 300] {
      let ext = String(repeating: "x", count: extensionLength)
      for stem in ["", "a", emoji, String(repeating: emoji, count: 20), "회의록", "é", zalgo, "."] {
        names.append(stem + "." + ext)
      }
      names.append(String(repeating: "é", count: 100) + "." + String(repeating: "é", count: extensionLength))
    }
    names += [zalgo, zalgo + zalgo, String(repeating: emoji, count: 20), String(repeating: "x", count: 600)]
    for fileName in names {
      for prefix in ["", Self.prefix] {
        let name = FileHelpers.fittingFileName(fileName, prefix: prefix)
        #expect(Self.diskBytes(name) <= 255, "\(fileName.utf8.count)-byte name with prefix \(prefix.isEmpty ? "none" : "uuid")")
        #expect(!name.isEmpty)
        #expect(name.hasPrefix(prefix))
      }
    }
  }

  @Test func normalNamesAreUnchanged() {
    for fileName in ["meeting notes.pdf", "report", "notes.📝", "会議資料.docx", ".env"] {
      #expect(FileHelpers.fittingFileName(fileName, prefix: Self.prefix) == Self.prefix + fileName)
      #expect(FileHelpers.fittingFileName(fileName) == fileName)
    }
    #expect(OriginalMediaStore.safeFileName("IMG_0001.HEIC") == "IMG_0001.HEIC")
  }

  @Test func keptOriginalsFitTooWithoutAPrefix() throws {
    let name = OriginalMediaStore.safeFileName(String(repeating: "b", count: 300) + ".jpg")
    #expect(name.utf8.count == 255)
    #expect(name.hasSuffix(".jpg"))
  }
}
