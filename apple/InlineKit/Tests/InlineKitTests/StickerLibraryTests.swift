import Foundation
import GRDB
import InlineProtocol
import RealtimeV2
import Testing

@testable import Auth
@testable import InlineKit

@Suite("Stickers")
@MainActor
struct StickerLibraryTests {
  private nonisolated static func sticker(_ id: Int64, pack: Int64 = 1, _ emojis: [String] = ["😀"], keywords: [String] = []) -> Sticker {
    .with {
      $0.id = id
      $0.packID = pack
      $0.emojis = emojis
      $0.keywords = keywords
      $0.format = .lottie
      $0.w = 512
      $0.h = 512
    }
  }

  private nonisolated static func pack(_ id: Int64, version: Int32 = 1, title: String = "Cats") -> StickerPack {
    .with {
      $0.id = id
      $0.title = title
      $0.version = version
    }
  }

  private static func auth(_ userID: Int64 = 42) -> AuthHandle {
    let initial = AuthSnapshot(status: .authenticated(AuthCredentials(userId: userID, token: "\(userID):token")), didHydrate: true)
    let cache = AuthSnapshotCache(initial: initial)
    return AuthHandle(cache: cache, store: AuthStore(
      cache: cache, mocked: true, namespace: UUID().uuidString, readSnapshot: { @Sendable _, _, _ in initial }
    ))
  }

  private func settled(_ store: StickerLibraryStore, _ condition: (StickerShelf) -> Bool) async throws {
    for _ in 0 ..< 400 {
      if condition(store.shelf) { return }
      try await Task.sleep(for: .milliseconds(10))
    }
    Issue.record("The library never got there: \(store.shelf)")
  }

  // MARK: Library

  @Test func theLibraryIsFetchedThenKeptOnTheDevice() async throws {
    let database = AppDatabase.empty()
    let server = StickerServer()
    await server.set { state in
      state.library = .with {
        $0.hash = 7
        $0.packs = [Self.pack(1), Self.pack(2)]
        $0.favorites = [Self.sticker(11)]
      }
      state.contents = [1: [Self.sticker(10), Self.sticker(11)], 2: [Self.sticker(20, pack: 2)]]
    }
    let store = StickerLibraryStore(database: database, auth: Self.auth(), realtime: { server })
    store.refresh()
    try await settled(store) { $0.stickers.count == 2 }
    #expect(store.shelf.all.map(\.id) == [11, 10, 20])

    // The next launch shows it before the server answers, and asks for nothing it has.
    await server.set { $0.requests = []; $0.isOffline = true }
    try await Task.sleep(for: .milliseconds(100))
    let next = StickerLibraryStore(database: database, auth: Self.auth(), realtime: { server })
    next.refresh()
    try await settled(next) { $0.stickers.count == 2 }
    #expect(next.shelf == store.shelf)
    await server.set { $0.isOffline = false }
    next.refresh()
    try await Task.sleep(for: .milliseconds(150))
    let requests = await server.state.requests
    #expect(requests.last == "library 7")
    #expect(!requests.contains { $0.hasPrefix("pack") })
  }

  @Test func nothingIsFetchedWhileStickersAreOff() async throws {
    let server = StickerServer()
    let store = StickerLibraryStore(database: .empty(), auth: Self.auth(), realtime: { server }, isEnabled: { false })
    store.start()
    store.refresh()
    try await Task.sleep(for: .milliseconds(100))
    #expect(await server.state.requests.isEmpty)
  }

  @Test func onlyPacksThatChangedAreFetchedAgain() async throws {
    let server = StickerServer()
    await server.set { state in
      state.library = .with { $0.hash = 1; $0.packs = [Self.pack(1), Self.pack(2)] }
      state.contents = [1: [Self.sticker(10)], 2: [Self.sticker(20, pack: 2)]]
    }
    let store = StickerLibraryStore(database: .empty(), auth: Self.auth(), realtime: { server })
    store.refresh()
    try await settled(store) { $0.stickers.count == 2 }

    await server.set { state in
      state.requests = []
      state.library = .with { $0.hash = 2; $0.packs = [Self.pack(1), Self.pack(2, version: 2)] }
      state.contents[2] = [Self.sticker(20, pack: 2), Self.sticker(21, pack: 2)]
    }
    store.refresh()
    try await settled(store) { $0.stickers[2]?.count == 2 }
    #expect(await server.state.requests == ["library 1", "pack 2"])
  }

  @Test func aFailedChangeIsTakenBack() async throws {
    let server = StickerServer()
    await server.set { state in
      state.library = .with { $0.hash = 1; $0.packs = [Self.pack(1)] }
      state.contents = [1: [Self.sticker(10)]]
    }
    let store = StickerLibraryStore(database: .empty(), auth: Self.auth(), realtime: { server })
    store.refresh()
    try await settled(store) { $0.stickers.count == 1 }

    await server.set { $0.refusesChanges = true }
    let change = Task { try await store.setFavorite(Self.sticker(10), true) }
    try await settled(store) { $0.isFavorite(10) }
    await #expect(throws: (any Error).self) { try await change.value }
    try await settled(store) { !$0.isFavorite(10) }
  }

  @Test func changesShowAtOnce() async throws {
    let server = StickerServer()
    await server.set { state in
      state.library = .with { $0.hash = 1; $0.packs = [Self.pack(1), Self.pack(2), Self.pack(3)] }
      state.isHeld = true
    }
    let store = StickerLibraryStore(database: .empty(), auth: Self.auth(), realtime: { server })
    let add = Task { try? await store.add(Self.pack(9)) }
    try await settled(store) { $0.packs.map(\.id) == [9] }
    #expect(store.shelf.packs[0].added)
    store.noteSent(Self.sticker(1))
    store.noteSent(Self.sticker(2))
    store.noteSent(Self.sticker(1))
    #expect(store.shelf.recents.map(\.id) == [1, 2])
    await server.set { $0.isHeld = false }
    await add.value
    #expect(store.shelf.packs.map(\.id) == [1, 2, 3])
  }

  @Test func logoutEmptiesIt() async throws {
    let server = StickerServer()
    await server.set { $0.library = .with { $0.hash = 1; $0.packs = [Self.pack(1)] } }
    let store = StickerLibraryStore(database: .empty(), auth: Self.auth(), realtime: { server })
    store.refresh()
    try await settled(store) { $0.packs.count == 1 }
    store.reset()
    #expect(store.shelf == StickerShelf())
  }

  // MARK: Finding

  @Test func stickersAreFoundByEmojiKeywordAndPack() {
    var shelf = StickerShelf()
    shelf.packs = [Self.pack(1, title: "Office Cats"), Self.pack(2, title: "Memes")]
    shelf.stickers = [
      1: [Self.sticker(10, ["👍🏽"]), Self.sticker(11, ["❤️", "😀"])],
      2: [Self.sticker(20, pack: 2, ["😭"], keywords: ["deadline", "friday"])],
    ]
    shelf.recents = [Self.sticker(20, pack: 2, ["😭"])]
    shelf.favorites = [Self.sticker(11, ["❤️", "😀"])]

    #expect(shelf.all.map(\.id) == [11, 20, 10])
    #expect(shelf.stickers(for: "👍").map(\.id) == [10])
    #expect(shelf.stickers(for: "❤").map(\.id) == [11])
    #expect(shelf.stickers(for: "🚀").isEmpty)
    // A recent carries no keywords of its own; its pack does.
    #expect(shelf.search("dead", emojis: []).map(\.id) == [20])
    #expect(shelf.search("line", emojis: []).isEmpty)
    #expect(shelf.search("cats", emojis: []).map(\.id) == [11, 10])
    #expect(shelf.search("sad", emojis: ["😭"]).map(\.id) == [20])
    #expect(shelf.search("  ", emojis: ["😭"]).isEmpty)
  }

  // MARK: Messages

  @Test func aStickerMessageKeepsItsSticker() throws {
    let database = AppDatabase.empty()
    let received = InlineProtocol.Message.with {
      $0.id = 5
      $0.chatID = 7
      $0.fromID = 42
      $0.date = 1_790_000_000
      $0.peerID = .with { $0.chat = .with { $0.chatID = 7 } }
      $0.isSticker = true
      $0.sticker = Self.sticker(10, ["🎉"])
    }
    try database.dbWriter.write { db in
      try User(id: 42, email: nil, firstName: "Me").save(db)
      try Chat(id: 7, date: Date(), type: .thread, title: "Chat", spaceId: nil).save(db)
      _ = try Message.save(db, protocolMessage: received, publishChanges: false)
      let stored = try #require(try Message.fetchOne(db, key: ["messageId": 5, "chatId": 7]))
      #expect(stored.sticker == received.sticker)
      #expect(stored.stringRepresentationWithEmoji == "🎉 Sticker")
      #expect(stored.stringRepresentationPlain == "🎉 Sticker")

      // Its pack is taken down: the server sends words in its place.
      var removed = received
      removed.clearSticker()
      removed.isSticker = false
      removed.message = "This sticker was removed"
      _ = try Message.save(db, protocolMessage: removed, publishChanges: false)
      let later = try #require(try Message.fetchOne(db, key: ["messageId": 5, "chatId": 7]))
      #expect(later.sticker == nil)
      #expect(later.isSticker != true)
      #expect(later.text == "This sticker was removed")
    }
    #expect(MessageNotificationPreview.body(for: received) == "🎉 Sticker")
  }

  @Test func aStickerIsSentByItsID() throws {
    let transaction = SendMessageTransaction(text: nil, peerId: .thread(id: 7), chatId: 7, sticker: Self.sticker(10))
    let restored = try JSONDecoder().decode(SendMessageTransaction.self, from: JSONEncoder().encode(transaction))
    guard case let .sendMessage(input)? = restored.input(from: restored.context) else {
      Issue.record("Not a send")
      return
    }
    #expect(input.isSticker)
    #expect(input.media.sticker.stickerID == 10)
    #expect(!input.hasMessage)
  }

  // MARK: Files

  @Test("sticker files stay out of the caches folder other apps use")
  func ownFolder() throws {
    let caches = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
    let owner = try StickerFiles.folder().deletingLastPathComponent()
    #expect(owner.lastPathComponent == Bundle.main.bundleIdentifier ?? "chat.inline")
    #expect(owner.deletingLastPathComponent().standardizedFileURL == caches.standardizedFileURL)
  }

  @Test func aStickerAndItsStillAreKeptApart() async throws {
    let sticker = Sticker.with { $0.id = Int64.random(in: 1 ... .max); $0.size = 3 }
    let files = try ["\(sticker.id)", "\(sticker.id)_still"].map { try StickerFiles.folder().appendingPathComponent($0) }
    defer { for file in files { try? FileManager.default.removeItem(at: file) } }
    try Data([1, 2, 3]).write(to: files[0])
    // Its size isn't known, so any is taken.
    try Data([4]).write(to: files[1])
    #expect(try await StickerFiles.data(for: sticker) == Data([1, 2, 3]))
    #expect(try await StickerFiles.data(for: sticker, still: true) == Data([4]))
  }

  @Test func theFileCacheDropsWhatWasNotShownForLongest() throws {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: folder) }
    for (name, age) in [("new", 1.0), ("middle", 100), ("old", 1000)] {
      let file = folder.appendingPathComponent(name)
      try Data(count: 100).write(to: file)
      try FileManager.default.setAttributes([.modificationDate: Date(timeIntervalSinceNow: -age)], ofItemAtPath: file.path)
    }
    StickerFiles.trim(folder, to: 250)
    #expect(try FileManager.default.contentsOfDirectory(atPath: folder.path).sorted() == ["middle", "new"])
  }
}

/// A server with one user's library.
private actor StickerServer: InlineRPCRealtime {
  struct State {
    var library = StickerLibrary()
    var contents: [Int64: [Sticker]] = [:]
    var requests: [String] = []
    var isOffline = false
    var isHeld = false
    var refusesChanges = false
  }

  private(set) var state = State()

  func set(_ change: @Sendable (inout State) -> Void) { change(&state) }

  func callRpcDirect(
    method _: InlineProtocol.Method, input: RpcCall.OneOf_Input?, timeout _: Duration?, accountToken _: AuthAccountMutationToken?
  ) async throws -> InlineProtocol.RpcResult.OneOf_Result? {
    if state.isOffline { throw URLError(.notConnectedToInternet) }
    while state.isHeld { try await Task.sleep(for: .milliseconds(5)) }
    switch input {
    case let .getStickerLibrary(input)?:
      state.requests.append("library \(input.hash)")
      return .getStickerLibrary(.with { if input.hash != state.library.hash { $0.library = state.library } })
    case let .getStickerPack(input)?:
      state.requests.append("pack \(input.packID)")
      return .getStickerPack(.with {
        $0.pack = state.library.packs.first { $0.id == input.packID } ?? .init()
        $0.stickers = state.contents[input.packID] ?? []
      })
    case .updateStickerLibrary?:
      try await Task.sleep(for: .milliseconds(50))
      if state.refusesChanges { throw URLError(.badServerResponse) }
      return .updateStickerLibrary(.with { $0.library = state.library })
    default:
      return nil
    }
  }

  func applyUpdatesAndWait(_: [InlineProtocol.Update], accountToken _: AuthAccountMutationToken) async throws {}
}
