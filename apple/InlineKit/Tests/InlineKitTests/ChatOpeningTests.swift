import Foundation
import GRDB
@testable import InlineKit
import Testing

@Suite("Where a chat opens")
struct ChatOpeningTests {
  private static let peer = Peer.thread(id: 1)

  // MARK: Day start

  /// A day pill's jump (fixture messages are dated at their id, in seconds): the day's first cached message, and
  /// whether unknown history lies just before it (then older history is fetched first).
  @Test @MainActor
  func dayStartIsTheFirstMessageOfTheDayWhenHistoryBeforeItIsKnown() async throws {
    let fixture = try await Fixture(messageCount: 2_400)
    try await fixture.cache(rows: [1 ... 2_400], certified: [1 ... Self.max])
    let found = try await fixture.database.reader.read { db in
      try ChatDayStart.earliestCached(
        db, peer: Self.peer, dayStart: Date(timeIntervalSince1970: 1_000), dayEnd: Date(timeIntervalSince1970: 1_100)
      )
    }
    #expect(found?.messageId == 1_000)
    #expect(found?.holeBefore == false)
    // Certified history: no fetch, the cached first message.
    let first = try await ChatDayStart.firstMessageId(
      peer: Self.peer, dayStart: Date(timeIntervalSince1970: 1_000), dayEnd: Date(timeIntervalSince1970: 1_100),
      database: fixture.database
    )
    #expect(first == 1_000)
  }

  @Test @MainActor
  func dayStartAfterAHoleAsksForOlderHistory() async throws {
    let fixture = try await Fixture(messageCount: 2_400)
    try await fixture.cache(rows: [1_050 ... 2_400], certified: [1_050 ... Self.max])
    let found = try await fixture.database.reader.read { db in
      try ChatDayStart.earliestCached(
        db, peer: Self.peer, dayStart: Date(timeIntervalSince1970: 1_000), dayEnd: Date(timeIntervalSince1970: 1_100)
      )
    }
    #expect(found?.messageId == 1_050)
    #expect(found?.holeBefore == true)
    // A day with nothing cached has no start to go to.
    let none = try await fixture.database.reader.read { db in
      try ChatDayStart.earliestCached(
        db, peer: Self.peer, dayStart: Date(timeIntervalSince1970: 3_000), dayEnd: Date(timeIntervalSince1970: 3_100)
      )
    }
    #expect(none == nil)
  }

  // MARK: Saved place

  @Test @MainActor
  func savedPlaceInsideHistoryOpensAroundItsRow() async throws {
    let fixture = try await Fixture(messageCount: 2_400)
    let place = ChatReadingPlace(messageId: 1_000, offset: 12)
    let opening = try await fixture.resolve(saved: place)

    #expect(opening.anchor == .saved(place))
    #expect(!opening.droppedSavedPlace)
    #expect(opening.unreadBoundary == nil)
    #expect(opening.uncachedUnreadBoundary == nil)
    let ids = opening.messages.map(\.message.messageId)
    #expect(ids.contains(1_000))
    #expect(ids == Array(956 ... 1_043))
    #expect(try await fixture.isContinuous(opening.messages))

    // The prepared state carries the same window with its own metadata, and the view model keeps
    // every row of it.
    let state = try await fixture.prepare(saved: place)
    #expect(state.openAnchor == .saved(place))
    #expect(state.unreadBoundary == nil)
    #expect(state.messages.map(\.message.messageId) == ids)
    #expect(state.loadedWindowMetadata == (try await fixture.metadata(state.messages)))
    #expect(!state.historyCoverage.isAtCertifiedLiveEnd)
    let model = fixture.model(state)
    defer { model.dispose() }
    #expect(model.messages.map(\.message.messageId) == ids)
  }

  @Test @MainActor
  func savedPlaceInsideTheLatestPageOpensOnTheLatestPage() async throws {
    let fixture = try await Fixture(messageCount: 2_400)
    let place = ChatReadingPlace(messageId: 2_380, offset: 0)
    let latest = try await fixture.latest(60)
    let opening = try await fixture.resolve(saved: place, latest: latest)

    #expect(opening.anchor == .saved(place))
    #expect(opening.messages.map(\.id) == latest.map(\.id))

    let state = try await fixture.prepare(saved: place)
    let plain = try await fixture.prepare(saved: nil)
    #expect(state.openAnchor == .saved(place))
    #expect(state.messages.map(\.id) == plain.messages.map(\.id))
    #expect(state.loadedWindowMetadata == plain.loadedWindowMetadata)
    #expect(state.historyCoverage.isAtCertifiedLiveEnd)
  }

  /// As Telegram's restore: the next message takes the place at the same offset.
  @Test @MainActor
  func savedPlaceWhoseMessageWasDeletedOpensAtTheNextMessage() async throws {
    let fixture = try await Fixture(messageCount: 2_400)
    try await fixture.database.dbWriter.write { db in
      _ = try Message.filter(Column("chatId") == 1 && Column("messageId") == 1_000).deleteAll(db)
    }
    let opening = try await fixture.resolve(saved: .init(messageId: 1_000, offset: 4))

    #expect(opening.anchor == .saved(.init(messageId: 1_001, offset: 4)))
    #expect(!opening.droppedSavedPlace)
    #expect(opening.messages.contains { $0.message.messageId == 1_001 })
    #expect(try await fixture.isContinuous(opening.messages))
  }

  /// A cached row past a hole does not cost the place: the window stops at the hole.
  @Test @MainActor
  func savedPlaceNextToAHoleOpensOnItsSideOfIt() async throws {
    let fixture = try await Fixture(messageCount: 2_400)
    try await fixture.holeAround1_000()
    let place = ChatReadingPlace(messageId: 1_000, offset: 0)
    let opening = try await fixture.resolve(saved: place)

    #expect(opening.anchor == .saved(place))
    #expect(!opening.droppedSavedPlace)
    let ids = opening.messages.map(\.message.messageId)
    #expect(ids == Array(956 ... 1_010))
    #expect(try await fixture.isContinuous(opening.messages))

    let state = try await fixture.prepare(saved: place)
    #expect(state.openAnchor == .saved(place))
    #expect(state.messages.map(\.message.messageId) == ids)
    #expect(!state.historyCoverage.hasCertifiedNewerEdge)
    let model = fixture.model(state)
    defer { model.dispose() }
    #expect(model.messages.map(\.message.messageId) == ids)
  }

  @Test @MainActor
  func savedPlaceInsideAHoleIsDroppedForTheLatestMessages() async throws {
    let fixture = try await Fixture(messageCount: 2_400)
    try await fixture.holeAround1_000()
    let latest = try await fixture.latest(60)
    let opening = try await fixture.resolve(saved: .init(messageId: 1_020, offset: 0), latest: latest)

    #expect(opening.anchor == .latest)
    #expect(opening.droppedSavedPlace)
    #expect(opening.unreadBoundary == nil)
    #expect(opening.messages.map(\.id) == latest.map(\.id))
  }

  @Test @MainActor
  func savedPlaceInsideAHoleIsDroppedForTheUnreadLine() async throws {
    let fixture = try await Fixture(messageCount: 2_400)
    try await fixture.holeAround1_000()
    try await fixture.setUnread(count: 300, readInboxMaxId: 2_100)
    let opening = try await fixture.resolve(saved: .init(messageId: 1_020, offset: 0))

    // Unread wins without looking at the place (kept for an open with nothing unread).
    #expect(opening.anchor == .unread(boundary: 2_100))
    #expect(!opening.droppedSavedPlace)
    #expect(opening.unreadBoundary == 2_100)
    #expect(opening.messages.contains { $0.message.messageId == 2_101 })

    let state = try await fixture.prepare(saved: .init(messageId: 1_020, offset: 0))
    #expect(state.openAnchor == .unread(boundary: 2_100))
    #expect(state.messages.map(\.id) == opening.messages.map(\.id))
  }

  /// Places left after the ways a reader gets far back, with the cache those leave behind:
  /// paged up from the newest messages (sparse rows below, like a reply's quoted message), a jump
  /// to a reply or search result (an around page of 100), and a jump then reading down two pages.
  /// Before 2026-11-25 every place within 44 rows of a cached row across a hole was dropped.
  @Test("a place left far back reopens there", arguments: [
    (rows: [1_000 ... 1_000, 1_790 ... 1_790, 1_801 ... 2_400], certified: [1_801 ... Self.max], places: [1_801, 1_820, 2_200]),
    (rows: [950 ... 1_049, 2_341 ... 2_400], certified: [950 ... 1_049, 2_341 ... Self.max], places: [950, 1_000, 1_010, 1_049]),
    (rows: [950 ... 1_169, 2_341 ... 2_400], certified: [950 ... 1_169, 2_341 ... Self.max], places: [1_100, 1_130, 1_169]),
  ] as [(rows: [ClosedRange<Int64>], certified: [ClosedRange<Int64>], places: [Int64])])
  @MainActor
  func placeLeftFarBackReopensThere(
    cache: (rows: [ClosedRange<Int64>], certified: [ClosedRange<Int64>], places: [Int64])
  ) async throws {
    let fixture = try await Fixture(messageCount: 2_400)
    try await fixture.cache(rows: cache.rows, certified: cache.certified)
    let run = try #require(cache.certified.first)
    for id in cache.places {
      let place = ChatReadingPlace(messageId: id, offset: 24)
      let state = try await fixture.prepare(saved: place)
      #expect(state.openAnchor == .saved(place), "place \(id)")
      let ids = state.messages.map(\.message.messageId)
      #expect(ids.contains(id))
      // Only the run the reader was in; nothing across its holes.
      #expect(ids.allSatisfy { run.contains($0) }, "place \(id)")
      let model = fixture.model(state)
      #expect(model.messages.map(\.message.messageId) == ids)
      model.dispose()
    }
  }

  @Test @MainActor
  func unreadWinsOverASavedPlaceAndKeepsIt() async throws {
    let fixture = try await Fixture(messageCount: 2_400)
    try await fixture.setUnread(count: 400, readInboxMaxId: 2_000)
    let place = ChatReadingPlace(messageId: 1_000, offset: 30)
    let opening = try await fixture.resolve(saved: place)

    // The unread position wins over the saved one, on both platforms.
    #expect(opening.anchor == .unread(boundary: 2_000))
    #expect(opening.unreadBoundary == 2_000)
    #expect(opening.uncachedUnreadBoundary == nil)
    #expect(!opening.droppedSavedPlace)
    #expect(opening.messages.contains { $0.message.messageId == 2_001 })

    let state = try await fixture.prepare(saved: place)
    #expect(state.openAnchor == .unread(boundary: 2_000))
    #expect(state.unreadBoundary == 2_000)
  }

  @Test @MainActor
  func unreadNearASavedPlaceOpensAtTheLine() async throws {
    let fixture = try await Fixture(messageCount: 2_400)
    try await fixture.setUnread(count: 1_400, readInboxMaxId: 1_010)
    let place = ChatReadingPlace(messageId: 1_000, offset: 0)
    let opening = try await fixture.resolve(saved: place)

    #expect(opening.anchor == .unread(boundary: 1_010))
    let boundary = try #require(opening.unreadBoundary)
    #expect(ChatUnreadOpening.firstUnreadMessageId(
      in: opening.messages, boundary: boundary, reachesHistoryStart: false
    ) == 1_011)
  }

  // MARK: Unread line

  @Test @MainActor
  func cachedUnreadLineOpensAroundTheBoundary() async throws {
    let fixture = try await Fixture(messageCount: 2_400)
    try await fixture.setUnread(count: 1_400, readInboxMaxId: 1_000)
    let opening = try await fixture.resolve(saved: nil)
    let expected = try #require(try await fixture.database.reader.read { db in
      try ChatUnreadOpening.certifiedWindow(db, peer: Self.peer, boundary: 1_000)
    })

    #expect(opening.anchor == .unread(boundary: 1_000))
    #expect(opening.unreadBoundary == 1_000)
    #expect(opening.uncachedUnreadBoundary == nil)
    #expect(!opening.droppedSavedPlace)
    #expect(opening.messages.map(\.id) == expected.map(\.id))

    let state = try await fixture.prepare(saved: nil)
    #expect(state.openAnchor == .unread(boundary: 1_000))
    #expect(state.unreadBoundary == 1_000)
    #expect(state.messages.map(\.id) == expected.map(\.id))
    #expect(state.loadedWindowMetadata == (try await fixture.metadata(expected)))
  }

  @Test @MainActor
  func unreadLineInsideTheLatestPageKeepsTheLatestPage() async throws {
    let fixture = try await Fixture(messageCount: 2_400)
    try await fixture.setUnread(count: 20, readInboxMaxId: 2_380)
    let latest = try await fixture.latest(60)
    let opening = try await fixture.resolve(saved: nil, latest: latest)

    #expect(opening.anchor == .unread(boundary: 2_380))
    #expect(opening.messages.map(\.id) == latest.map(\.id))
  }

  @Test @MainActor
  func uncachedUnreadLineOpensOnTheLatestMessages() async throws {
    let fixture = try await Fixture(messageCount: 2_400)
    try await fixture.database.dbWriter.write { db in
      try MessageHistoryCoverageStore.invalidate(db, chatId: 1)
      try MessageHistoryCoverageStore.subtract(
        db, chatId: 1, lowerId: 2_000, upperId: MessageHistoryHole.positiveMessageIDMax
      )
      // Dense ids prove themselves continuous; drop the stale rows so the hole is real.
      _ = try Message.filter(Column("messageId") > 1_000 && Column("messageId") < 2_000).deleteAll(db)
    }
    try await fixture.setUnread(count: 1_400, readInboxMaxId: 1_000)
    let latest = try await fixture.latest(60)
    let opening = try await fixture.resolve(saved: nil, latest: latest)

    #expect(opening.anchor == .latest)
    #expect(opening.unreadBoundary == 1_000)
    #expect(opening.uncachedUnreadBoundary == 1_000)
    #expect(!opening.droppedSavedPlace)
    #expect(opening.messages.map(\.id) == latest.map(\.id))

    let state = try await fixture.prepare(saved: nil)
    #expect(state.openAnchor == .latest)
    #expect(state.unreadBoundary == 1_000)
    // The list fetches around the line from this, as macOS does.
    #expect(state.uncachedUnreadBoundary == 1_000)
    #expect(state.messages.map(\.id) == latest.map(\.id))
  }

  // MARK: Latest

  @Test("nothing unread prepares the latest page as before", arguments: [false, true])
  @MainActor
  func nothingUnreadPreparesTheLatestPage(hasDialog: Bool) async throws {
    let fixture = try await Fixture(messageCount: 2_400)
    if hasDialog {
      try await fixture.setUnread(count: 0, readInboxMaxId: 2_400)
    }
    let latest = try await fixture.latest(60)
    let opening = try await fixture.resolve(saved: nil, latest: latest)
    #expect(opening.anchor == .latest)
    #expect(opening.unreadBoundary == nil)
    #expect(opening.uncachedUnreadBoundary == nil)
    #expect(!opening.droppedSavedPlace)
    #expect(opening.messages.map(\.id) == latest.map(\.id))

    // The same rows and metadata the latest-page read gives without an opening decision.
    let state = try await fixture.prepare(saved: nil)
    #expect(state.openAnchor == .latest)
    #expect(state.unreadBoundary == nil)
    #expect(state.messages.map(\.id) == latest.map(\.id))
    #expect(state.loadedWindowMetadata == (try await fixture.metadata(latest)))
    #expect(state.historyCoverage.isAtCertifiedLiveEnd)
    #expect(state.threadAnchor == nil)

    let loaded = MessagesProgressiveViewModel(
      peer: Self.peer, database: fixture.database, publisher: fixture.publisher, currentUserId: 1
    )
    defer { loaded.dispose() }
    let prepared = fixture.model(try await fixture.prepare(saved: nil, limit: MessagesProgressiveViewModel.defaultInitialLimit()))
    defer { prepared.dispose() }
    #expect(prepared.messages.map(\.id) == loaded.messages.map(\.id))
    #expect(prepared.canLoadOlderFromLocal == loaded.canLoadOlderFromLocal)
    #expect(prepared.canLoadNewerFromLocal == loaded.canLoadNewerFromLocal)
  }

  // MARK: Store

  @Test @MainActor
  func storeSavesReadsAndClearsAPlace() {
    let store = ChatReadingPlaceStore(accountId: { 7 })
    let place = ChatReadingPlace(messageId: 42, offset: 18.5)
    #expect(store.place(for: Self.peer) == nil)

    store.save(place, for: Self.peer)
    #expect(store.place(for: Self.peer) == place)
    #expect(store.place(for: .user(id: 1)) == nil)

    let moved = ChatReadingPlace(messageId: 43, offset: 0)
    store.save(moved, for: Self.peer)
    #expect(store.place(for: Self.peer) == moved)

    store.clear(for: Self.peer)
    #expect(store.place(for: Self.peer) == nil)
  }

  /// A second storage on the same database stands in for the next launch.
  @Test @MainActor
  func savedPlaceSurvivesARestart() async throws {
    let database = try AppDatabase(DatabaseQueue(configuration: AppDatabase.makeConfiguration(passphrase: "123")))
    let place = ChatReadingPlace(messageId: 42, offset: 18.5)
    let store = ChatReadingPlaceStore(accountId: { 7 }, storage: DatabaseChatReadingPlaceStorage(database: database))
    store.save(place, for: Self.peer)
    store.save(ChatReadingPlace(messageId: 9, offset: 0), for: .user(id: 3))
    store.clear(for: .user(id: 3))
    // Writes are queued in order; an empty write after them waits for all three.
    try await database.dbWriter.write { _ in }

    let relaunched = ChatReadingPlaceStore(
      accountId: { 7 }, storage: DatabaseChatReadingPlaceStorage(database: database)
    )
    #expect(relaunched.place(for: Self.peer) == place)
    #expect(relaunched.place(for: .user(id: 3)) == nil)

    let otherAccount = ChatReadingPlaceStore(
      accountId: { 8 }, storage: DatabaseChatReadingPlaceStorage(database: database)
    )
    #expect(otherAccount.place(for: Self.peer) == nil)
  }

  /// Logout clears every local table; a place must not outlive it.
  @Test @MainActor
  func logoutCleanupRemovesSavedPlaces() async throws {
    let database = try AppDatabase(DatabaseQueue(configuration: AppDatabase.makeConfiguration(passphrase: "123")))
    let store = ChatReadingPlaceStore(accountId: { 7 }, storage: DatabaseChatReadingPlaceStorage(database: database))
    store.save(ChatReadingPlace(messageId: 42, offset: 0), for: Self.peer)
    try await database.dbWriter.write { db in try AppDatabase.clearTables(db) }

    let relaunched = ChatReadingPlaceStore(
      accountId: { 7 }, storage: DatabaseChatReadingPlaceStorage(database: database)
    )
    #expect(relaunched.place(for: Self.peer) == nil)
  }

  @Test @MainActor
  func storeKeepsAccountsApart() {
    var account: Int64? = 1
    let store = ChatReadingPlaceStore(accountId: { account })
    let first = ChatReadingPlace(messageId: 10, offset: 5)
    store.save(first, for: Self.peer)

    account = 2
    #expect(store.place(for: Self.peer) == nil)
    let second = ChatReadingPlace(messageId: 20, offset: 0)
    store.save(second, for: Self.peer)
    store.clear(for: .user(id: 9))

    account = nil
    #expect(store.place(for: Self.peer) == nil)
    store.save(ChatReadingPlace(messageId: 30, offset: 0), for: Self.peer)
    store.clear(for: Self.peer)

    account = 1
    #expect(store.place(for: Self.peer) == first)
    account = 2
    #expect(store.place(for: Self.peer) == second)
  }

  private static let max = MessageHistoryHole.positiveMessageIDMax

  // MARK: Preparation

  @Test @MainActor
  func preparationClearsADroppedPlaceAndKeepsAShownOne() async throws {
    let fixture = try await Fixture(messageCount: 2_400)
    try await fixture.holeAround1_000()
    let store = ChatReadingPlaceStore(accountId: { 1 })
    let prepare: (Peer, ChatReadingPlace?) async throws -> MessagesProgressiveViewModel.InitialState = {
      try await fixture.prepare($0, saved: $1)
    }

    store.save(ChatReadingPlace(messageId: 1_020, offset: 0), for: Self.peer)
    let dropped = try await ChatOpenPreparation.readAtReadingPlace(peer: Self.peer, store: store, prepare: prepare)
    #expect(dropped.openAnchor == .latest)
    #expect(store.place(for: Self.peer) == nil)

    // A deleted message's place moves to its neighbour and is kept there.
    try await fixture.database.dbWriter.write { db in
      _ = try Message.filter(Column("chatId") == 1 && Column("messageId") == 1_000).deleteAll(db)
    }
    store.save(ChatReadingPlace(messageId: 1_000, offset: 6), for: Self.peer)
    let moved = try await ChatOpenPreparation.readAtReadingPlace(peer: Self.peer, store: store, prepare: prepare)
    #expect(moved.openAnchor == .saved(ChatReadingPlace(messageId: 1_001, offset: 6)))
    #expect(store.place(for: Self.peer) == ChatReadingPlace(messageId: 1_001, offset: 6))

    let shown = ChatReadingPlace(messageId: 2_200, offset: 8)
    store.save(shown, for: Self.peer)
    let state = try await ChatOpenPreparation.readAtReadingPlace(peer: Self.peer, store: store, prepare: prepare)
    #expect(state.openAnchor == .saved(shown))
    #expect(state.messages.contains { $0.message.messageId == 2_200 })
    #expect(store.place(for: Self.peer) == shown)
  }

  /// A chat shown without waiting (an iPad sidebar selection, a notification) opens where one read ahead does.
  @Test("reading at once opens where reading ahead does", arguments: [
    (unread: nil, saved: nil, anchor: .latest),
    (unread: nil, saved: ChatReadingPlace(messageId: 1_000, offset: 12), anchor: .saved(ChatReadingPlace(messageId: 1_000, offset: 12))),
    (unread: 2_000, saved: nil, anchor: .unread(boundary: 2_000)),
    (unread: 2_000, saved: ChatReadingPlace(messageId: 1_000, offset: 12), anchor: .unread(boundary: 2_000)),
  ] as [(unread: Int64?, saved: ChatReadingPlace?, anchor: ChatOpenAnchor)])
  @MainActor
  func readNowOpensWherePreparationDoes(
    opening: (unread: Int64?, saved: ChatReadingPlace?, anchor: ChatOpenAnchor)
  ) async throws {
    let fixture = try await Fixture(messageCount: 2_400)
    if let boundary = opening.unread {
      try await fixture.setUnread(count: Int(2_400 - boundary), readInboxMaxId: boundary)
    }
    let ahead = try await fixture.prepare(saved: opening.saved)
    let now = try fixture.readNow(saved: opening.saved)

    #expect(now.openAnchor == opening.anchor)
    #expect(now.openAnchor == ahead.openAnchor)
    #expect(now.messages.map(\.id) == ahead.messages.map(\.id))
    #expect(now.loadedWindowMetadata == ahead.loadedWindowMetadata)
    #expect(now.unreadBoundary == ahead.unreadBoundary)
    #expect(now.uncachedUnreadBoundary == ahead.uncachedUnreadBoundary)
    #expect(now.publicationRevision == ahead.publicationRevision)
  }

  @Test @MainActor
  func readNowClearsADroppedPlaceAndKeepsAShownOne() async throws {
    let fixture = try await Fixture(messageCount: 2_400)
    try await fixture.holeAround1_000()
    let store = ChatReadingPlaceStore(accountId: { 1 })
    func readNow() -> MessagesProgressiveViewModel.InitialState? {
      ChatOpenPreparation.readNow(peer: Self.peer, store: store) { _, saved in try fixture.readNow(saved: saved) }
    }

    store.save(ChatReadingPlace(messageId: 1_020, offset: 0), for: Self.peer)
    #expect(readNow()?.openAnchor == .latest)
    #expect(store.place(for: Self.peer) == nil)

    let shown = ChatReadingPlace(messageId: 2_200, offset: 8)
    store.save(shown, for: Self.peer)
    #expect(readNow()?.openAnchor == .saved(shown))
    #expect(store.place(for: Self.peer) == shown)

    // A failed read keeps the place; the list then opens on its own window.
    struct ReadFailed: Error {}
    #expect(ChatOpenPreparation.readNow(peer: Self.peer, store: store) { _, _ in throw ReadFailed() } == nil)
    #expect(store.place(for: Self.peer) == shown)
  }
}

private struct Fixture {
  let database: AppDatabase
  let publisher: MessagesPublisher

  @MainActor init(messageCount: Int64) async throws {
    let queue = try DatabaseQueue(configuration: AppDatabase.makeConfiguration(passphrase: "123"))
    database = try AppDatabase(queue)
    publisher = MessagesPublisher(database: database)
    try await queue.write { db in
      try User(id: 1, email: nil, firstName: "Opening fixture").insert(db)
      try Chat(
        id: 1,
        date: Date(timeIntervalSince1970: 1),
        type: .thread,
        title: "Opening",
        spaceId: nil,
        lastMsgId: messageCount
      ).insert(db)
      for id in Int64(1) ... messageCount {
        var message = Message(
          messageId: id, fromId: 1, date: Date(timeIntervalSince1970: Double(id)), text: "Fixture",
          peerUserId: nil, peerThreadId: 1, chatId: 1
        )
        try message.saveMessage(db)
      }
      try MessageHistoryCoverageStore.subtract(
        db,
        chatId: 1,
        lowerId: 1,
        upperId: MessageHistoryHole.positiveMessageIDMax
      )
    }
  }

  /// Keeps only the given rows and certifies only the given ranges, as server pages leave them.
  func cache(rows: [ClosedRange<Int64>], certified: [ClosedRange<Int64>]) async throws {
    try await database.dbWriter.write { db in
      let all = try Message.filter(Column("chatId") == 1).fetchAll(db).map(\.messageId)
      let kept = all.filter { id in rows.contains { $0.contains(id) } }
      _ = try Message.filter(Column("chatId") == 1 && !kept.contains(Column("messageId"))).deleteAll(db)
      try MessageHistoryCoverageStore.invalidate(db, chatId: 1)
      for range in certified {
        try MessageHistoryCoverageStore.subtract(db, chatId: 1, lowerId: range.lowerBound, upperId: range.upperBound)
      }
    }
  }

  /// History around 1,000 is cached but a hole at 1,011 ... 1,029 cuts it off from the rest.
  func holeAround1_000() async throws {
    try await database.dbWriter.write { db in
      try MessageHistoryCoverageStore.invalidate(db, chatId: 1)
      try MessageHistoryCoverageStore.subtract(db, chatId: 1, lowerId: 1, upperId: 1_010)
      try MessageHistoryCoverageStore.subtract(
        db, chatId: 1, lowerId: 1_030, upperId: MessageHistoryHole.positiveMessageIDMax
      )
      // The rows inside the hole are stale cache, not history.
      _ = try Message.filter(Column("messageId") > 1_010 && Column("messageId") < 1_030).deleteAll(db)
    }
  }

  func setUnread(count: Int, readInboxMaxId: Int64) async throws {
    try await database.dbWriter.write { db in
      let chat = try #require(try Chat.fetchOne(db, id: 1))
      var dialog = Dialog(optimisticForChat: chat)
      dialog.unreadCount = count
      dialog.readInboxMaxId = readInboxMaxId
      try dialog.save(db)
    }
  }

  func latest(_ limit: Int) async throws -> [FullMessage] {
    try await database.reader.read { db in
      try FullMessage.queryRequest(currentUserId: 1)
        .filter(Column("chatId") == 1)
        .order(Column("messageId").desc)
        .limit(limit)
        .fetchAll(db)
        .reversed()
    }
  }

  func resolve(saved: ChatReadingPlace?, latest: [FullMessage]? = nil) async throws -> ChatOpening.Resolution {
    var page = latest ?? []
    if latest == nil { page = try await self.latest(60) }
    let latest = page
    return try await database.reader.read { db in
      let dialog = try Dialog.get(peerId: .thread(id: 1)).fetchOne(db)
      return try ChatOpening.resolve(
        db, peer: .thread(id: 1), saved: saved,
        unreadCount: dialog?.unreadCount, readInboxMaxId: dialog?.readInboxMaxId, latest: latest
      )
    }
  }

  @MainActor func prepare(
    _ peer: Peer = .thread(id: 1),
    saved: ChatReadingPlace?,
    limit: Int = 60
  ) async throws -> MessagesProgressiveViewModel.InitialState {
    try await MessagesProgressiveViewModel.prepareInitialState(
      peer: peer, limit: limit, savedPlace: saved, database: database, publisher: publisher, currentUserId: 1
    )
  }

  @MainActor func readNow(saved: ChatReadingPlace?) throws -> MessagesProgressiveViewModel.InitialState {
    try MessagesProgressiveViewModel.initialStateNow(
      peer: .thread(id: 1), limit: 60, savedPlace: saved, database: database, publisher: publisher, currentUserId: 1
    )
  }

  func metadata(_ rows: [FullMessage]) async throws -> MessagesProgressiveViewModel.LoadedWindowMetadata {
    try await database.reader.read { db in
      try MessagesProgressiveViewModel.loadedWindowMetadata(db, peer: .thread(id: 1), messages: rows)
    }
  }

  func isContinuous(_ rows: [FullMessage]) async throws -> Bool {
    try await database.reader.read { db in
      try ChatOpening.isContinuous(rows, db: db, peer: .thread(id: 1))
    }
  }

  @MainActor func model(_ state: MessagesProgressiveViewModel.InitialState) -> MessagesProgressiveViewModel {
    MessagesProgressiveViewModel(
      peer: .thread(id: 1), initialState: state, database: database, publisher: publisher, currentUserId: 1
    )
  }
}
