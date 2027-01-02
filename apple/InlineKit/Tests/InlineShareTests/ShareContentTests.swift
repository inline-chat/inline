import Foundation
import ImageIO
import InlineKit
import InlineProtocol
import InlineSharedSnapshot
import os
import RealtimeV2
import Testing
import UniformTypeIdentifiers
@testable import InlineShare

@Suite("Shared content", .timeLimit(.minutes(1)))
struct ShareContentTests {
  @Test("types", arguments: [
    (["public.jpeg"], nil, ShareFileKind.photo),
    (["public.heic", "public.jpeg"], "IMG_1.HEIC", .photo),
    (["public.jpeg"], "Screenshot 2026-12-21 at 10.42", .photo),
    (["public.png"], "report.pages", nil),
    (["com.apple.quicktime-movie"], "IMG_2.MOV", .video),
    (["com.adobe.pdf"], "paper", .document),
    (["com.adobe.pdf", "public.jpeg"], "paper.pdf", .document),
    (["public.file-url", "public.png"], "a.png", .photo),
    (["public.file-url", "public.zip-archive"], "a.zip", .document),
    (["public.vcard"], "Kate Bell", .document),
    (["com.apple.ical.ics"], nil, .document),
    (["com.apple.pkpass"], nil, .document),
    (["public.zip-archive"], "a.zip", .document),
    (["public.url"], nil, nil),
    (["public.plain-text"], nil, nil),
    (["public.plain-text"], "Shopping", nil),
    (["public.plain-text"], "About node.js", nil),
    (["public.utf8-plain-text"], "notes.txt", .document),
    (["public.url", "public.plain-text"], "notes.txt", nil),
    (["public.comma-separated-values-text"], nil, .document),
    (["public.comma-separated-values-text", "public.plain-text"], "table.csv", .document),
    (["public.url", "public.comma-separated-values-text"], nil, nil),
    (["public.url", "public.comma-separated-values-text"], "table.csv", nil),
    (["public.url", "public.data"], nil, nil),
  ] as [([String], String?, ShareFileKind?)])
  func types(identifiers: [String], name: String?, kind: ShareFileKind?) {
    #expect(ShareFileTypes.file(identifiers: identifiers, suggestedName: name)?.kind == kind)
  }

  @Test("names")
  func names() {
    #expect(ShareFileNames.name(suggested: "a/b.png", fileURL: nil, typeIdentifier: "public.png") == "a_b.png")
    #expect(ShareFileNames.name(suggested: "photo", fileURL: nil, typeIdentifier: "public.jpeg") == "photo.jpeg")
    #expect(ShareFileNames.name(suggested: "Shot at 10.42", fileURL: nil, typeIdentifier: "public.png") == "Shot at 10.42.png")
    #expect(ShareFileNames.name(suggested: nil, fileURL: URL(fileURLWithPath: "/x/tmp1.tmp"), typeIdentifier: "com.adobe.pdf") == "tmp1.pdf")
    for whole in ["می\u{200C}خواهم.pdf", "👩‍👩‍👧.pdf"] {
      #expect(ShareFileNames.name(suggested: whole, fileURL: nil, typeIdentifier: "com.adobe.pdf") == whole)
    }
    #expect(ShareFileNames.name(suggested: "a\u{202E}fdp.\u{7}exe", fileURL: nil, typeIdentifier: nil) == "a_fdp._exe")
    let long = ShareFileNames.name(suggested: String(repeating: "x", count: 400) + ".pdf", fileURL: nil, typeIdentifier: nil)
    #expect(long.count == 180 && long.hasSuffix(".pdf"))
  }

  @Test("a link already in the text isn't repeated")
  func linkInText() throws {
    let link = try #require(URL(string: "https://inline.chat/"))
    #expect(ShareContent(texts: ["Look: https://inline.chat"], links: [link]).messageText() == "Look: https://inline.chat")
    #expect(ShareContent(texts: ["See https://inline.chat."], links: [link]).messageText() == "See https://inline.chat.")
    #expect(ShareContent(texts: ["Inline"], links: [link]).messageText() == "Inline\n\nhttps://inline.chat/")
    #expect(ShareContent(texts: ["https://inline.chat/docs"], links: [link]).messageText() == "https://inline.chat/docs\n\nhttps://inline.chat/")
    #expect(ShareContent(links: [link]).messageText(caption: " hi ") == "hi\n\nhttps://inline.chat/")
    #expect(ShareContent().messageText(caption: "  ") == nil)
  }

  @Test("reads links and text in order, once each, and lists files unread")
  func reads() async throws {
    let link = try #require(URL(string: "https://inline.chat"))
    let photo = NSItemProvider()
    photo.registerFileRepresentation(forTypeIdentifier: "public.jpeg", visibility: .all) { _ in
      Issue.record("a file is read only when it is prepared")
      return nil
    }
    let reading = await ShareContentReader.read([
      ShareContentReader.SharedItem(text: "Title", attachments: [
        NSItemProvider(object: "Title" as NSString),
        NSItemProvider(object: link as NSURL),
        NSItemProvider(object: link as NSURL),
        photo,
      ]),
    ])
    #expect(reading.content.texts == ["Title"])
    #expect(reading.content.links == [link])
    #expect(reading.content.files.map(\.kind) == [.photo])
    #expect(reading.unsupported == 0)
  }

  @Test("takes thirty files and says how many it left")
  func limit() async {
    let providers = (0 ..< 34).map { _ in
      let provider = NSItemProvider()
      provider.registerDataRepresentation(forTypeIdentifier: "public.jpeg", visibility: .all) { _ in nil }
      return provider
    }
    let reading = await ShareContentReader.read([.init(attachments: providers)])
    #expect(reading.content.files.count == 30)
    #expect(reading.skippedFiles == 4)
  }

  @Test("a folder is skipped and said so, and a package on disk can't be copied")
  func folders() async throws {
    let folder = NSItemProvider()
    folder.registerFileRepresentation(forTypeIdentifier: "public.folder", visibility: .all) { _ in nil }
    let reading = await ShareContentReader.read([.init(attachments: [folder])])
    #expect(reading.content.isEmpty)
    #expect(reading.unsupported == 1)

    let root = FileManager.default.temporaryDirectory.appendingPathComponent("share-tests-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: root) }
    let workspace = try ShareWorkspace(root: root)
    let package = root.appendingPathComponent("Deck.key", isDirectory: true)
    try FileManager.default.createDirectory(at: package, withIntermediateDirectories: true)
    #expect(throws: CocoaError.self) { try workspace.copy(package, name: "Deck.key") }
  }

  @Test("cancelling a load that never answers returns at once and cancels the provider")
  func cancelsLoad() async throws {
    let progress = Progress(totalUnitCount: 1)
    let task = Task { try await ShareProviderLoad<Int>().value(patience: .seconds(60)) { _ in progress } }
    try await Task.sleep(for: .milliseconds(20))
    task.cancel()
    await #expect(throws: CancellationError.self) { try await task.value }
    #expect(progress.isCancelled)
  }

  @Test("a provider that goes silent ends the load, one that keeps moving doesn't")
  func stalledLoad() async throws {
    await #expect(throws: ShareProviderStalled.self) {
      try await ShareProviderLoad<Int>().value(patience: .milliseconds(30)) { _ in nil }
    }
    let progress = Progress(totalUnitCount: 100)
    let value = try await ShareProviderLoad<Int>().value(patience: .milliseconds(200)) { load in
      Task {
        for _ in 0 ..< 10 {
          try? await Task.sleep(for: .milliseconds(50))
          progress.completedUnitCount += 1
        }
        load.finish(.success(7))
      }
      return progress
    }
    #expect(value == 7)
  }

  @Test("a late answer after a cancel is told so")
  func lateAnswer() {
    let load = ShareProviderLoad<Int>()
    #expect(load.finish(.failure(CancellationError())))
    #expect(!load.finish(.success(1)))
  }

  @Test("chats: the suggested one first, archived ones only when searched for")
  func chats() {
    func chat(_ id: Int64, _ title: String, date: Double, pinned: Bool = false, archived: Bool = false) -> SharedChat {
      SharedChat(
        id: id, title: title, peerUserId: nil, peerThreadId: id, lastMessageDate: Date(timeIntervalSince1970: date),
        pinned: pinned, spaceName: nil, emoji: nil, archived: archived
      )
    }
    let data = ShareExtensionData(chats: [
      chat(1, "Old", date: 1), chat(2, "Pinned", date: 0, pinned: true), chat(3, "Résumé review", date: 5),
      chat(4, "Archived plans", date: 9, archived: true),
    ], users: [])
    let chats = ShareChats(data, suggestedConversation: "inline:thread:1")
    #expect(chats.all.map(\.id) == [1, 2, 3, 4])
    #expect(chats.matching("", selected: []).map(\.id) == [1, 2, 3])
    #expect(chats.matching("review resume", selected: []).map(\.id) == [3])
    #expect(chats.matching("archived", selected: []).map(\.id) == [4])
    #expect(chats.matching("", selected: [4]).map(\.id) == [1, 2, 3, 4])
    // Chosen by searching: on top, the latest first. Taken back, a chat keeps its place, unless it
    // is archived.
    #expect(chats.matching("", selected: [3, 4], found: [3, 4]).map(\.id) == [4, 3, 1, 2])
    #expect(chats.matching("", selected: [], found: [3, 4]).map(\.id) == [3, 1, 2])
    #expect(chats.matching("review resume", selected: [3], found: [3]).map(\.id) == [3])
  }

  @Test("picked chats go by first name, unless someone else in the list has it too")
  func shortTitles() {
    func person(_ id: Int64, _ first: String, _ last: String, title: String = "") -> (SharedChat, SharedUser) {
      (
        SharedChat(
          id: id, title: title, peerUserId: id * 10, peerThreadId: nil, lastMessageDate: nil,
          pinned: nil, spaceName: nil, emoji: nil
        ),
        SharedUser(id: id * 10, firstName: first, lastName: last, displayName: nil)
      )
    }
    let people = [
      person(1, "Dana", "Whitfield"), person(2, "Dana", "Moreno"), person(3, "Cara", "Lindqvist"),
      person(4, "Sam", "Okafor", title: "Support desk"), person(5, "", ""),
    ]
    let thread = SharedChat(
      id: 6, title: "Coast trip", peerUserId: nil, peerThreadId: 6, lastMessageDate: nil,
      pinned: nil, spaceName: nil, emoji: nil
    )
    let chats = ShareChats(ShareExtensionData(chats: people.map(\.0) + [thread], users: people.map(\.1)))
    let picked = chats.chats([3, 1, 6, 2, 4, 5, 99])
    #expect(picked.map(\.id) == [3, 1, 6, 2, 4, 5])
    #expect(picked.dropLast().map { chats.shortTitle(of: $0) }
      == ["Cara", "Dana Whitfield", "Coast trip", "Dana Moreno", "Support desk"])
    #expect(chats.shortTitle(of: picked[5]) == chats.title(of: picked[5]))
  }

  @Test("removes what an abandoned share left, not what another is using")
  func workspace() throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent("share-tests-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: root) }
    let old = try ShareWorkspace(root: root)
    let dead = try ShareWorkspace(root: root, processID: Self.deadProcess)
    let open = try ShareWorkspace(root: root, processID: getppid())
    try FileManager.default.setAttributes(
      [.modificationDate: Date().addingTimeInterval(-2 * 24 * 60 * 60)], ofItemAtPath: old.directory.path
    )
    let current = try ShareWorkspace(root: root)
    #expect(!FileManager.default.fileExists(atPath: old.directory.path))
    #expect(!FileManager.default.fileExists(atPath: dead.directory.path))
    #expect(FileManager.default.fileExists(atPath: open.directory.path))
    current.remove()
    #expect(!FileManager.default.fileExists(atPath: current.directory.path))
  }

  @Test("a text file arrives as the file it is, also from an app that hands over a string, plain or formatted")
  func textFiles() async throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent("share-tests-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: root) }
    let preparer = try ShareFilePreparer(workspace: ShareWorkspace(root: root))
    let notes = root.appendingPathComponent("notes.txt")
    try Data("one".utf8).write(to: notes)
    let file = try #require(NSItemProvider(contentsOf: notes))
    file.suggestedName = "notes.txt"
    let string = NSItemProvider(item: "a,b" as NSString, typeIdentifier: UTType.commaSeparatedText.identifier)
    string.suggestedName = "table.csv"
    let formatted = NSItemProvider(item: NSAttributedString(string: "two"), typeIdentifier: UTType.plainText.identifier)
    formatted.suggestedName = "formatted.txt"

    let files = await ShareContentReader.read([.init(attachments: [file, string, formatted])]).content.files
    #expect(files.map(\.kind) == [.document, .document, .document])
    var prepared: [PreparedShareFile] = []
    for file in files { try await prepared.append(preparer.prepare(file)) }
    #expect(prepared.map(\.name) == ["notes.txt", "table.csv", "formatted.txt"])
    #expect(try prepared.map { try String(contentsOf: $0.url, encoding: .utf8) } == ["one", "a,b", "two"])
    #expect(prepared.map(\.mimeType) == ["text/plain", "text/csv", "text/plain"])
  }

  @Test("everything prepared is in the share's folder, where its thumbnail is written too")
  func preparedInFolder() async throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent("share-tests-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: root) }
    let workspace = try ShareWorkspace(root: root)
    let preparer = ShareFilePreparer(workspace: workspace)
    func picture(_ type: UTType, frames: Int) throws -> URL {
      let url = root.appendingPathComponent("picture").appendingPathExtension(for: type)
      let file = try #require(CGImageDestinationCreateWithURL(url as CFURL, type.identifier as CFString, frames, nil))
      for frame in 0 ..< frames {
        let context = try #require(CGContext(
          data: nil, width: 64, height: 64, bitsPerComponent: 8, bytesPerRow: 0,
          space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue
        ))
        context.setFillColor(red: frame == 0 ? 1 : 0, green: 0, blue: 1, alpha: 1)
        context.fill(CGRect(x: 0, y: 0, width: 64, height: 64))
        CGImageDestinationAddImage(file, try #require(context.makeImage()), nil)
      }
      #expect(CGImageDestinationFinalize(file))
      return url
    }
    let notes = root.appendingPathComponent("notes.txt")
    try Data("one".utf8).write(to: notes)

    var prepared: [PreparedShareFile] = []
    for (url, kind) in try [(picture(.png, frames: 1), ShareFileKind.photo), (picture(.gif, frames: 3), .photo), (notes, .document)] {
      try await prepared.append(preparer.prepare(ShareFile(source: .url(url), suggestedName: nil, typeIdentifier: nil, kind: kind)))
    }
    #expect(prepared.map(\.kind) == [.photo, .video, .document])
    #expect(prepared[1].thumbnail != nil)
    for file in prepared {
      #expect(file.url.deletingLastPathComponent().standardizedFileURL.path == workspace.directory.standardizedFileURL.path)
      #expect(file.byteCount > 0)
    }
  }

  @Test("a text file's text, also given next to the file, goes once", arguments: ["string", "data", "file"])
  func textGivenTwice(as kind: String) async throws {
    let notes = FileManager.default.temporaryDirectory.appendingPathComponent("share-tests-\(UUID().uuidString).txt")
    defer { try? FileManager.default.removeItem(at: notes) }
    try Data("one\ntwo\n".utf8).write(to: notes)
    let type = UTType.plainText.identifier
    let file = kind == "string" ? NSItemProvider(item: "one\ntwo\n" as NSString, typeIdentifier: type) : NSItemProvider()
    if kind == "data" {
      file.registerDataRepresentation(forTypeIdentifier: type, visibility: .all) { $0(Data("one\ntwo\n".utf8), nil); return nil }
    } else if kind == "file" {
      file.registerFileRepresentation(forTypeIdentifier: type, visibility: .all) { $0(notes, false, nil); return nil }
    }
    file.suggestedName = "notes.txt"

    let same = await ShareContentReader.read([.init(text: "one\ntwo", attachments: [file])]).content
    #expect(same.texts.isEmpty && same.files.count == 1)
    let other = await ShareContentReader.read([.init(text: "About it", attachments: [file])]).content
    #expect(other.texts == ["About it"] && other.files.count == 1)
  }

  @Test("the copies uploads are read from go away with a share iOS ended")
  func stagedCopies() async throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent("share-tests-\(UUID().uuidString)")
    let app = FileManager.default.temporaryDirectory.appendingPathComponent("share-tests-\(UUID().uuidString)")
    defer { for url in [root, app] { try? FileManager.default.removeItem(at: url) } }
    let dead = try ShareWorkspace(root: root, processID: Self.deadProcess)
    let staging = ShareUploadStaging(workspace: dead, cancellations: FileNativeUploadStagingStore(root: app))
    let copy = try await staging.stage(logicalID: "1:share", sourceURL: dead.write(Data([1]), name: "a.jpg"))
    let id = Data(repeating: 7, count: 16)
    await staging.recordPendingCancellation(uploadID: id, owner: "1")
    #expect(FileManager.default.fileExists(atPath: copy.path))

    _ = try ShareWorkspace(root: root)
    #expect(!FileManager.default.fileExists(atPath: copy.path))
    // The app still has to tell the server.
    #expect(await FileNativeUploadStagingStore(root: app).pendingCancellationIDs(owner: "1") == [id])
  }

  @Test("takes over the unfinished uploads of a share iOS ended, until the server drops them")
  func abandonedUploads() async throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent("share-tests-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: root) }
    let ids = (0 ..< 4).map { Data(repeating: UInt8(0xFB + $0), count: 16) }
    let server = FakeUploads()

    // Still open, so nobody else's to drop.
    let open = try ShareWorkspace(root: root, processID: getppid())
    open.noteUpload(Data(repeating: 1, count: 16))

    // Creates four, finishes one, and dies.
    let dead = try ShareWorkspace(root: root, processID: Self.deadProcess)
    let first = NotedUploadTransport(base: server, workspace: dead)
    for id in ids {
      _ = try await first.callUploadRPC(method: .createUpload, input: .createUpload(.with { $0.uploadID = id }), timeout: nil)
    }
    _ = try await first.callUploadRPC(method: .finishUpload, input: .finishUpload(.with { $0.uploadID = ids[0] }), timeout: nil)

    // The next one is offline for one of them, and ends; the one after that gets the last.
    let second = try ShareWorkspace(root: root)
    #expect(Set(second.abandonedUploads) == Set(ids[1...]))
    server.failures.withLock { $0 = [ids[1]: 404, ids[2]: 500] }
    await NotedUploadTransport(base: server, workspace: second).cancelAbandoned()
    #expect(server.canceled.withLock { $0 } == [ids[3]])
    _ = try second.write(Data([1]), name: "a.jpg")
    second.remove()
    let third = try ShareWorkspace(root: root)
    #expect(third.abandonedUploads == [ids[2]])
    server.failures.withLock { $0 = [:] }
    await NotedUploadTransport(base: server, workspace: third).cancelAbandoned()
    third.remove()
    #expect(try ShareWorkspace(root: root).abandonedUploads.isEmpty)
  }

  /// Above the highest process ID there is.
  private static let deadProcess: Int32 = 999_999
}

/// Answers creates, finishes and cancels as the server does.
private final class FakeUploads: NativeUploadRPCTransport {
  let canceled = OSAllocatedUnfairLock<Set<Data>>(initialState: [])
  let failures = OSAllocatedUnfairLock<[Data: Int]>(initialState: [:])

  func callUploadRPC(
    method _: InlineProtocol.Method, input: RpcCall.OneOf_Input?, timeout _: Duration?
  ) async throws -> RpcResult.OneOf_Result? {
    switch input {
    case let .createUpload(create)?: return .createUpload(.with { $0.uploadID = create.uploadID })
    case .finishUpload?: return .finishUpload(.with { $0.complete = .init() })
    case let .cancelUpload(cancel)?:
      if let code = failures.withLock({ $0[cancel.uploadID] }) {
        throw RealtimeDirectRpcError.rpcError(errorCode: .internalError, message: nil, code: code)
      }
      canceled.withLock { _ = $0.insert(cancel.uploadID) }
      return .cancelUpload(.with { $0.canceled = true })
    default: return nil
    }
  }
}
