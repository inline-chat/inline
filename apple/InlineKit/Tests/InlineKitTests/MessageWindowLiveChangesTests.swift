import Foundation
import GRDB
import InlineProtocol
import Synchronization
import Testing

@testable import InlineKit

/// Live publications derive the window's metadata in memory where it follows from the rows they
/// add. Each case checks the derived value against the one read from the same database.
@Suite("Live window metadata derived without the database")
struct LiveWindowMetadataDerivationTests {
  private static let peer = Peer.thread(id: 1)

  /// Chat 1 with server messages 1...`saved`; coverage certified over `certified`.
  private struct Fixture {
    let queue: DatabaseQueue
    let database: AppDatabase

    init(saved: ClosedRange<Int64>, certified: ClosedRange<Int64>?) throws {
      queue = try DatabaseQueue(configuration: AppDatabase.makeConfiguration(passphrase: "123"))
      database = try AppDatabase(queue)
      try queue.write { (db: Database) throws in
        try User(id: 1, email: nil, firstName: "Own sender").insert(db)
        try User(id: 2, email: nil, firstName: "Incoming sender").insert(db)
        try Chat(id: 1, date: Date(timeIntervalSince1970: 1), type: .thread, title: "Live", spaceId: nil)
          .insert(db)
        for id in saved {
          try Self.save(db, messageID: id, randomID: nil)
        }
        if let certified {
          try MessageHistoryCoverageStore.subtract(
            db, chatId: 1, lowerId: certified.lowerBound, upperId: certified.upperBound
          )
        }
      }
    }

    static let liveEnd: ClosedRange<Int64> = 1 ... MessageHistoryHole.positiveMessageIDMax

    @discardableResult
    static func save(_ db: Database, messageID: Int64, randomID: Int64?) throws -> FullMessage {
      var message = Message(
        messageId: messageID, randomId: randomID, fromId: messageID < 0 ? 1 : 2,
        date: Date(timeIntervalSince1970: Double(abs(messageID))), text: "Message \(messageID)",
        peerUserId: nil, peerThreadId: 1, chatId: 1, out: messageID < 0,
        status: messageID < 0 ? .sending : .sent
      )
      try message.saveMessage(db)
      let row = try FullMessage.queryRequest(currentUserId: 1)
        .filter(Column("chatId") == 1 && Column("messageId") == messageID).fetchOne(db)
      return try #require(row)
    }

    func rows(_ ids: [Int64]) throws -> [FullMessage] {
      try queue.read { db in
        try ids.map { id in
          let row = try FullMessage.queryRequest(currentUserId: 1)
            .filter(Column("chatId") == 1 && Column("messageId") == id).fetchOne(db)
          return try #require(row)
        }
      }
    }

    func insert(messageID: Int64, randomID: Int64? = nil) throws -> FullMessage {
      try queue.write { db in try Self.save(db, messageID: messageID, randomID: randomID) }
    }

    /// The send `randomID` gains server ID `messageID`, through the reducer a send response uses.
    func confirm(randomID: Int64, as messageID: Int64) throws -> FullMessage {
      try queue.write { db in
        var update = InlineProtocol.UpdateMessageId()
        update.randomID = randomID
        update.messageID = messageID
        try update.apply(db, currentUserId: 1)
        let row = try FullMessage.queryRequest(currentUserId: 1)
          .filter(Column("chatId") == 1 && Column("messageId") == messageID).fetchOne(db)
        return try #require(row)
      }
    }

    func metadata(_ messages: [FullMessage]) throws -> MessagesProgressiveViewModel.LoadedWindowMetadata {
      try queue.read { db in
        try MessagesProgressiveViewModel.loadedWindowMetadata(db, peer: peer, messages: messages)
      }
    }
  }

  @Test("a send without a server ID leaves the metadata as read", arguments: [true, false])
  func optimisticAdd(atLiveEnd: Bool) throws {
    // Without a certified tail, only a row without a server ID is derived.
    let fixture = try Fixture(saved: 1 ... 20, certified: atLiveEnd ? Fixture.liveEnd : 1 ... 20)
    let window = try fixture.rows(Array(11 ... 20))
    let before = try fixture.metadata(window)
    #expect(before.historyCoverage.isAtCertifiedLiveEnd == atLiveEnd)

    let pending = try fixture.insert(messageID: -5, randomID: 5)
    let after = window + [pending]
    let derived = before.addingLiveRows(withMessageIDs: [-5], to: after)
    #expect(derived == (try fixture.metadata(after)))
    #expect(derived == before)
  }

  @Test("new messages at the certified live end", arguments: [[21], [21, 22], [22, 21]] as [[Int64]])
  func incomingAtLiveEnd(ids: [Int64]) throws {
    let fixture = try Fixture(saved: 1 ... 20, certified: Fixture.liveEnd)
    var window = try fixture.rows(Array(11 ... 20))
    var metadata = try fixture.metadata(window)
    // Publications may arrive one by one, in either order.
    for id in ids {
      let incoming = try fixture.insert(messageID: id)
      window.append(incoming)
      let derived = try #require(metadata.addingLiveRows(withMessageIDs: [id], to: window))
      #expect(derived == (try fixture.metadata(window)))
      #expect(derived.historyCoverage.isAtCertifiedLiveEnd)
      #expect(derived.newestLoadedMessageId == window.map(\.message.messageId).max())
      metadata = derived
    }
  }

  @Test("a batch of new messages at the certified live end")
  func incomingBatchAtLiveEnd() throws {
    let fixture = try Fixture(saved: 1 ... 20, certified: Fixture.liveEnd)
    let window = try fixture.rows(Array(11 ... 20))
    let before = try fixture.metadata(window)
    let incoming = try [21, 22].map { try fixture.insert(messageID: $0) }
    let after = window + incoming
    let derived = before.addingLiveRows(withMessageIDs: [21, 22], to: after)
    #expect(derived == (try fixture.metadata(after)))
  }

  @Test("a send gaining its server ID at the certified live end", arguments: [false, true])
  func confirmationAtLiveEnd(incomingFirst: Bool) throws {
    let fixture = try Fixture(saved: 1 ... 20, certified: Fixture.liveEnd)
    var window = try fixture.rows(Array(11 ... 20))
    let pending = try fixture.insert(messageID: -5, randomID: 5)
    window.append(pending)
    var metadata = try fixture.metadata(window)
    // Another member's message can take the next ID before the send is confirmed.
    if incomingFirst {
      window.append(try fixture.insert(messageID: 21))
      metadata = try #require(metadata.addingLiveRows(withMessageIDs: [21], to: window))
    }
    let confirmedID: Int64 = incomingFirst ? 22 : 21
    let confirmed = try fixture.confirm(randomID: 5, as: confirmedID)
    let index = try #require(window.firstIndex { $0.id == pending.id })
    window[index] = confirmed
    let derived = metadata.addingLiveRows(withMessageIDs: [confirmedID], to: window)
    #expect(derived == (try fixture.metadata(window)))
  }

  @Test("a confirmation out of server order keeps the newest row and the live end")
  func confirmationBelowNewest() throws {
    let fixture = try Fixture(saved: 1 ... 20, certified: Fixture.liveEnd)
    var window = try fixture.rows(Array(11 ... 20))
    let pending = try fixture.insert(messageID: -5, randomID: 5)
    window.append(pending)
    window.append(try fixture.insert(messageID: 22))
    let metadata = try fixture.metadata(window)
    let confirmed = try fixture.confirm(randomID: 5, as: 21)
    window[try #require(window.firstIndex { $0.id == pending.id })] = confirmed
    let derived = try #require(metadata.addingLiveRows(withMessageIDs: [21], to: window))
    #expect(derived == (try fixture.metadata(window)))
    #expect(derived.newestLoadedMessageId == 22)
  }

  @Test("a window short of the certified live end reads its new server IDs")
  func uncertifiedTailReads() throws {
    // Unknown tail past 20.
    let tailHole = try Fixture(saved: 1 ... 20, certified: 1 ... 20)
    let tailWindow = try tailHole.rows(Array(11 ... 20))
    let tailMetadata = try tailHole.metadata(tailWindow)
    let tailIncoming = try tailHole.insert(messageID: 21)
    #expect(tailMetadata.addingLiveRows(withMessageIDs: [21], to: tailWindow + [tailIncoming]) == nil)

    // Saved rows past the window's newest.
    let cached = try Fixture(saved: 1 ... 20, certified: Fixture.liveEnd)
    let cachedWindow = try cached.rows(Array(1 ... 10))
    let cachedMetadata = try cached.metadata(cachedWindow)
    #expect(cachedMetadata.hasNewerLocalMessages)
    let cachedIncoming = try cached.insert(messageID: 21)
    #expect(cachedMetadata.addingLiveRows(withMessageIDs: [21], to: cachedWindow + [cachedIncoming]) == nil)
  }

  @Test("rows older than the window, an empty window, or metadata of another window read")
  func unrelatedChangesRead() throws {
    let fixture = try Fixture(saved: 1 ... 20, certified: Fixture.liveEnd)
    let window = try fixture.rows(Array(11 ... 20))
    let metadata = try fixture.metadata(window)

    // A row below the oldest one moves the older edge.
    let older = try fixture.rows([5])
    #expect(metadata.addingLiveRows(withMessageIDs: [5], to: older + window) == nil)

    // Nothing with a server ID was loaded, so the older edge is unknown.
    let empty = try fixture.metadata([])
    let incoming = try fixture.insert(messageID: 21)
    #expect(empty.addingLiveRows(withMessageIDs: [21], to: [incoming]) == nil)

    // The window was cut back since this metadata was read.
    let trimmed = Array(window.prefix(5))
    #expect(metadata.addingLiveRows(withMessageIDs: [21], to: trimmed + [incoming]) == nil)
    #expect(metadata.addingLiveRows(withMessageIDs: [-5], to: trimmed) == nil)
  }

  @Test("the view model derives live sends, confirmations and new messages in memory", arguments: [false, true])
  @MainActor
  func viewModelDerivesLiveRows(reversed: Bool) async throws {
    let fixture = try Fixture(saved: 1 ... 20, certified: Fixture.liveEnd)
    let publisher = MessagesPublisher(database: fixture.database)
    let rows = try fixture.rows(Array(11 ... 20))
    let model = MessagesProgressiveViewModel(
      peer: Self.peer, reversed: reversed,
      initialState: .init(messages: rows, loadedWindowMetadata: try fixture.metadata(rows)),
      database: fixture.database, publisher: publisher, currentUserId: 1
    )
    defer { model.dispose() }
    #expect(model.historyCoverage.isAtCertifiedLiveEnd)

    func expectMatchesDatabase() throws {
      #expect(model.windowMetadata == (try fixture.metadata(model.messages)))
      #expect(model.liveMetadataDatabaseReads == 0)
    }

    let pending = try fixture.insert(messageID: -5, randomID: 5)
    publisher.publisher.send(.add(.init(messages: [pending], peer: Self.peer)))
    try expectMatchesDatabase()

    let incoming = try fixture.insert(messageID: 21)
    publisher.publisher.send(.add(.init(messages: [incoming], peer: Self.peer)))
    try expectMatchesDatabase()

    let confirmed = try fixture.confirm(randomID: 5, as: 22)
    publisher.publisher.send(.update(.init(message: confirmed, animated: false, peer: Self.peer)))
    #expect(model.messages.contains { $0.id == pending.id && $0.message.messageId == 22 })
    try expectMatchesDatabase()
    #expect(model.newestLoadedMessageId == 22)
    #expect(model.historyCoverage.isAtCertifiedLiveEnd)

    // A row published unchanged may follow a coverage change: it still reads.
    publisher.publisher.send(.update(.init(message: confirmed, animated: false, peer: Self.peer)))
    #expect(model.liveMetadataDatabaseReads == 1)
    #expect(model.windowMetadata == (try fixture.metadata(model.messages)))
  }

  @Test("the view model reads new server IDs when its tail is not certified")
  @MainActor
  func viewModelReadsUncertifiedTail() async throws {
    let fixture = try Fixture(saved: 1 ... 20, certified: 1 ... 20)
    let publisher = MessagesPublisher(database: fixture.database)
    let rows = try fixture.rows(Array(11 ... 20))
    let model = MessagesProgressiveViewModel(
      peer: Self.peer,
      initialState: .init(messages: rows, loadedWindowMetadata: try fixture.metadata(rows)),
      database: fixture.database, publisher: publisher, currentUserId: 1
    )
    defer { model.dispose() }

    let pending = try fixture.insert(messageID: -5, randomID: 5)
    publisher.publisher.send(.add(.init(messages: [pending], peer: Self.peer)))
    #expect(model.liveMetadataDatabaseReads == 0)

    let incoming = try fixture.insert(messageID: 21)
    publisher.publisher.send(.add(.init(messages: [incoming], peer: Self.peer)))
    #expect(model.liveMetadataDatabaseReads == 1)
    #expect(model.windowMetadata == (try fixture.metadata(model.messages)))
  }
}

/// A reload reads the database while live changes keep arriving. Neither may lose the other.
@Suite("A reload under live changes")
@MainActor
struct ReloadUnderLiveChangesTests {
  @Test("finishes while a bot streams edits into the chat")
  func finishesDuringStreamingEdits() async throws {
    let window = try WindowFixture(messages: 40)
    defer { window.model.dispose() }
    var reloads = 0
    window.model.observe { if case .reload = $0 { reloads += 1 } }

    window.reload()
    for edit in 1 ... 30 {
      // The reload starts, and has its rows by the time the main thread is done with the next edit.
      await Task.yield()
      window.waitForReads()
      try window.edit(40, text: "Streaming \(edit)", revision: Int64(edit))
    }
    #expect(reloads >= 1)

    try await window.settle()
    #expect(window.model.messages.last?.message.text == "Streaming 30")
    try window.expectMatchesDatabase()
  }

  @Test("keeps what arrived while it was reading")
  func keepsChangesPublishedDuringTheRead() async throws {
    let window = try WindowFixture(messages: 40)
    defer { window.model.dispose() }

    window.reload()
    await Task.yield()
    window.waitForReads()
    // The reload has its rows and waits for the main thread. All of this is newer.
    try window.receive(41)
    try window.edit(39, text: "Edited", revision: 1)
    try window.delete(38)
    try window.send(randomID: 7)
    #expect(window.model.hasPendingReload)
    try await window.settle()

    #expect(window.model.messages.map(\.message.messageId).suffix(4) == [39, 40, 41, -7])
    #expect(!window.model.messages.contains { $0.message.messageId == 38 })
    #expect(window.model.messages.first { $0.message.messageId == 39 }?.message.text == "Edited")
    try window.expectMatchesDatabase()
  }

  @Test("is followed by another when more was asked for meanwhile")
  func readsAgainForALaterRequest() async throws {
    let window = try WindowFixture(messages: 40)
    defer { window.model.dispose() }
    var reloads = 0
    window.model.observe { if case .reload = $0 { reloads += 1 } }

    window.reload()
    await Task.yield()
    window.waitForReads()
    // Only the database knows about this one: the second request is what tells the window.
    try window.editSilently(40, text: "After the first read")
    window.reload()
    window.reload()
    try await window.settle()

    #expect(reloads == 2)
    #expect(window.model.messages.last?.message.text == "After the first read")
  }

  @Test("an older read of an edited message doesn't undo the newer one")
  func staleEditIsIgnored() throws {
    let window = try WindowFixture(messages: 40)
    defer { window.model.dispose() }
    let first = try window.editSilently(40, text: "First", revision: 1)
    let second = try window.editSilently(40, text: "Second", revision: 2)
    window.publish(.update(.init(message: second, animated: false, peer: WindowFixture.peer)))
    window.publish(.update(.init(message: first, animated: false, peer: WindowFixture.peer)))
    #expect(window.model.messages.last?.message.text == "Second")
  }

  @Test("a row read before the first edit doesn't undo it")
  func lateRowFromBeforeTheFirstEdit() throws {
    let window = try WindowFixture(messages: 40)
    defer { window.model.dispose() }
    let unedited = try window.editSilently(40, text: "Unedited", revision: 0)
    try window.edit(40, text: "Edited", revision: 1)
    window.publish(.update(.init(message: unedited, animated: false, peer: WindowFixture.peer)))
    #expect(window.model.messages.last?.message.text == "Edited")
  }

  @Test("edits that arrive in the wrong order while it reads leave the newest one")
  func editsOutOfOrderDuringTheRead() async throws {
    let window = try WindowFixture(messages: 40)
    defer { window.model.dispose() }
    try window.edit(40, text: "Read", revision: 1)
    window.reload()
    await Task.yield()
    window.waitForReads()
    let second = try window.editSilently(40, text: "Second", revision: 2)
    let third = try window.editSilently(40, text: "Third", revision: 3)
    window.publish(.update(.init(message: third, animated: false, peer: WindowFixture.peer)))
    window.publish(.update(.init(message: second, animated: false, peer: WindowFixture.peer)))
    #expect(window.model.hasPendingReload)
    try await window.settle()

    #expect(window.model.messages.last?.message.text == "Third")
    try window.expectMatchesDatabase()
  }

  /// The reload has read message 40. It is deleted, and then its own publication arrives, read before that.
  @Test("a message deleted while it reads doesn't come back with a late publication")
  func lateAddAfterADeletionDuringTheRead() async throws {
    let window = try WindowFixture(messages: 40)
    defer { window.model.dispose() }
    let row = try window.editSilently(40, text: "To delete", revision: 1)
    window.reload()
    await Task.yield()
    window.waitForReads()
    try window.delete(40)
    window.publish(.add(.init(messages: [row], peer: WindowFixture.peer)))
    #expect(window.model.hasPendingReload)
    try await window.settle()

    #expect(window.model.messages.last?.message.messageId == 39)
    try window.expectMatchesDatabase()
  }

  /// A message deleted and published as new again is right as published: only the database can tell.
  @Test("a message that came back while it reads stays")
  func messageBackAfterADeletionDuringTheRead() async throws {
    let window = try WindowFixture(messages: 40)
    defer { window.model.dispose() }
    window.reload()
    await Task.yield()
    window.waitForReads()
    try window.delete(40)
    try window.receive(40)
    #expect(window.model.hasPendingReload)
    try await window.settle()

    #expect(window.model.messages.last?.message.messageId == 40)
    try window.expectMatchesDatabase()
  }

  /// Catch-up deleted message 41 and asked for a reload. The message's own publication, read before that,
  /// arrives while the reload is reading.
  @Test("a message published late doesn't come back once it is gone")
  func lateAddOfADeletedMessage() async throws {
    let window = try WindowFixture(messages: 40)
    defer { window.model.dispose() }
    let row = try window.save(messageID: 41, randomID: nil)
    try window.deleteSilently(41)
    window.reload()
    await Task.yield()
    window.waitForReads()
    window.publish(.add(.init(messages: [row], peer: WindowFixture.peer)))
    #expect(window.model.hasPendingReload)
    try await window.settle()

    #expect(window.model.messages.last?.message.messageId == 40)
    try window.expectMatchesDatabase()
  }

  @Test("a row published late doesn't undo a change that left its revision alone")
  func lateUpdateAtTheSameRevision() async throws {
    let window = try WindowFixture(messages: 40)
    defer { window.model.dispose() }
    let earlier = try window.editSilently(40, text: "Earlier", revision: 1)
    try window.editSilently(40, text: "Later", revision: 1)
    window.reload()
    await Task.yield()
    window.waitForReads()
    window.publish(.update(.init(message: earlier, animated: false, peer: WindowFixture.peer)))
    #expect(window.model.hasPendingReload)
    try await window.settle()

    #expect(window.model.messages.last?.message.text == "Later")
    try window.expectMatchesDatabase()
  }

  @Test("a message past unknown history isn't shown as the next one")
  func arrivalPastAGap() async throws {
    // Nothing is known after 40, so 41...44 may exist.
    let window = try WindowFixture(messages: 40, knownUpTo: 40)
    defer { window.model.dispose() }
    #expect(!window.model.historyCoverage.isAtCertifiedLiveEnd)
    func showsAcrossTheGap() -> Bool {
      let shown = Set(window.model.messages.map(\.message.messageId))
      return shown.contains(40) && shown.contains(45)
    }
    var reloads = 0
    window.model.observe { [model = window.model] change in
      guard case .reload = change else { return }
      reloads += 1
      let shown = Set(model.messages.map(\.message.messageId))
      #expect(!(shown.contains(40) && shown.contains(45)))
    }

    window.reload()
    await Task.yield()
    window.waitForReads()
    try window.receive(45)
    #expect(window.model.hasPendingReload)
    try await window.settle()
    #expect(reloads >= 1)
    #expect(!showsAcrossTheGap())
  }

  @Test("keeps the rows on screen when its history may have a gap", arguments: [false, true])
  func coverageLost(duringAReload: Bool) async throws {
    let window = try WindowFixture(messages: 40)
    defer { window.model.dispose() }
    // A deleted message leaves IDs that aren't consecutive, which alone say nothing about a gap.
    try window.delete(30)
    let shown = window.model.messages.map(\.message.messageId)
    #expect(window.model.historyCoverage.isAtCertifiedLiveEnd)

    if duringAReload {
      window.reload()
      await Task.yield()
      window.waitForReads()
    }
    try window.forgetCoverage()
    window.publish(.historyCoverageChanged(peer: WindowFixture.peer))
    #expect(window.model.hasPendingReload == duringAReload)
    try await window.settle()

    // A reload also fills a short window up to a screenful, above the rows shown.
    #expect(window.model.messages.map(\.message.messageId).suffix(shown.count) == shown[...])
    #expect(!window.model.historyCoverage.isAtCertifiedLiveEnd)
    try window.expectMatchesDatabase()
  }

  /// Random messages, edits, deletes, sends, pages and reloads, with publications late and out of order
  /// between messages, and catch-up writes that only a reload announces. Once everything has arrived, the
  /// window shows exactly what the database holds. Some seeds use a pool, where a reload can overtake a page.
  @Test("ends up showing the database, whatever the order", arguments: 0 ..< 20)
  func matchesTheDatabaseInTheEnd(seed: Int) async throws {
    var random = SeededRandom(seed: UInt64(seed) &* 7_919 &+ 11)
    let window = try WindowFixture(messages: 200, reversed: seed.isMultiple(of: 2), pooled: seed.isMultiple(of: 5))
    defer { window.close() }
    var pages: [Task<Bool, Never>] = []
    var late: [(message: Int64, update: MessagesPublisher.UpdateType)] = []
    var nextID: Int64 = 201
    var nextRandomID: Int64 = 1
    var revision: Int64 = 1
    var unconfirmed: [Int64] = []

    /// Now or later, but after anything still to come about the same message.
    func deliver(_ update: MessagesPublisher.UpdateType, about message: Int64) {
      if late.contains(where: { $0.message == message }) || Int.random(in: 0 ..< 3, using: &random) == 0 {
        late.append((message, update))
      } else {
        window.publish(update)
      }
    }
    func deliverOneLate() {
      guard let message = late.randomElement(using: &random)?.message,
            let index = late.firstIndex(where: { $0.message == message })
      else { return }
      window.publish(late.remove(at: index).update)
    }

    for _ in 0 ..< 60 {
      let recent = Int64.random(in: max(1, nextID - 90) ..< nextID, using: &random)
      switch Int.random(in: 0 ..< 14, using: &random) {
        case 0 ... 2:
          let row = try window.save(messageID: nextID, randomID: nil)
          nextID += 1
          deliver(.add(.init(messages: [row], peer: WindowFixture.peer)), about: row.id)
        case 3 ... 5:
          revision += 1
          guard try window.rowID(recent) != nil else { continue }
          let row = try window.editSilently(recent, text: "Edit \(revision)", revision: revision)
          deliver(.update(.init(message: row, animated: false, peer: WindowFixture.peer)), about: row.id)
        case 6:
          guard let id = try window.rowID(recent) else { continue }
          try window.deleteSilently(recent)
          deliver(.delete(.init(messageIds: [recent], peer: WindowFixture.peer)), about: id)
        case 7:
          let row = try window.save(messageID: -nextRandomID, randomID: nextRandomID)
          unconfirmed.append(nextRandomID)
          nextRandomID += 1
          // The app publishes its own send at once.
          window.publish(.add(.init(messages: [row], peer: WindowFixture.peer)))
        case 8:
          guard let randomID = unconfirmed.popLast() else { continue }
          let row = try window.confirm(randomID: randomID, as: nextID)
          nextID += 1
          deliver(.update(.init(message: row, animated: false, peer: WindowFixture.peer)), about: row.id)
        case 9:
          window.reload()
        case 10:
          pages.append(Task { @MainActor in await window.model.loadBatchAsync(at: .older) })
        case 11, 12:
          guard let id = try window.rowID(recent), !late.contains(where: { $0.message == id }) else { continue }
          if Bool.random(using: &random) {
            try window.deleteSilently(recent)
          } else {
            revision += 1
            try window.editAtSameRevision(recent, text: "Caught up \(revision)")
          }
          window.reload()
        default:
          deliverOneLate()
      }
      for _ in 0 ..< Int.random(in: 0 ... 2, using: &random) { await Task.yield() }
    }
    while !late.isEmpty {
      deliverOneLate()
      if Bool.random(using: &random) { await Task.yield() }
    }
    for page in pages { _ = await page.value }
    try await window.settle()
    try window.expectMatchesDatabase()
  }
}

private struct SeededRandom: RandomNumberGenerator {
  private var state: UInt64
  init(seed: UInt64) { state = seed &+ 0x9E37_79B9_7F4A_7C15 }
  mutating func next() -> UInt64 {
    state &+= 0x9E37_79B9_7F4A_7C15
    var z = state
    z = (z ^ (z >> 30)) &* 0xBF58_476D_1CE4_E5B9
    z = (z ^ (z >> 27)) &* 0x94D0_49BB_1331_11EB
    return z ^ (z >> 31)
  }
}

/// A thread whose whole history is known, open at its newest message.
@MainActor
private final class WindowFixture {
  nonisolated static let peer = Peer.thread(id: 1)
  let queue: any DatabaseWriter
  let publisher: MessagesPublisher
  let model: MessagesProgressiveViewModel
  private let transcriptReads: ReadCounter
  private let reversed: Bool
  private let directory: URL?

  init(
    messages count: Int64, knownUpTo: Int64 = MessageHistoryHole.positiveMessageIDMax,
    reversed: Bool = false, pooled: Bool = false
  ) throws {
    let reads = ReadCounter()
    var configuration = AppDatabase.makeConfiguration(passphrase: "123")
    configuration.prepareDatabase { db in
      db.trace(options: .profile) { event in
        // A window's rows, as opposed to one row.
        if case let .profile(statement, _) = event, statement.sql.contains("LIMIT"), !statement.sql.hasSuffix("LIMIT 1") {
          reads.count()
        }
      }
    }
    if pooled {
      let directory = FileManager.default.temporaryDirectory.appendingPathComponent("inline-window-\(UUID())")
      try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
      queue = try DatabasePool(path: directory.appendingPathComponent("db.sqlite").path, configuration: configuration)
      self.directory = directory
    } else {
      queue = try DatabaseQueue(configuration: configuration)
      directory = nil
    }
    transcriptReads = reads
    self.reversed = reversed
    let database = try AppDatabase(queue)
    publisher = MessagesPublisher(database: database)
    try queue.write { db in
      try User(id: 1, email: nil, firstName: "Me").insert(db)
      try User(id: 2, email: nil, firstName: "Sender").insert(db)
      try Chat(id: 1, date: Date(timeIntervalSince1970: 1), type: .thread, title: "Live", spaceId: nil).insert(db)
      for id in 1 ... count { try Self.save(db, messageID: id, randomID: nil) }
      try MessageHistoryCoverageStore.subtract(db, chatId: 1, lowerId: 1, upperId: knownUpTo)
    }
    let state = try queue.read { db in
      let rows = try Array(Self.query.filter(Column("messageId") > count - 30).order(Column("messageId")).fetchAll(db))
      return try MessagesProgressiveViewModel.InitialState(
        messages: rows,
        threadAnchor: .resolved(nil),
        loadedWindowMetadata: MessagesProgressiveViewModel.loadedWindowMetadata(db, peer: Self.peer, messages: rows)
      )
    }
    model = MessagesProgressiveViewModel(
      peer: Self.peer, reversed: reversed, initialState: state,
      database: database, publisher: publisher, currentUserId: 1
    )
  }

  func close() {
    model.dispose()
    guard let directory else { return }
    try? queue.close()
    try? FileManager.default.removeItem(at: directory)
  }

  private nonisolated static var query: QueryInterfaceRequest<FullMessage> {
    FullMessage.queryRequest(currentUserId: 1).filter(Column("chatId") == 1)
  }

  // MARK: Database

  private nonisolated static func save(_ db: Database, messageID: Int64, randomID: Int64?) throws {
    var message = Message(
      messageId: messageID, randomId: randomID, fromId: messageID < 0 ? 1 : 2,
      // A send waits below everything that has arrived.
      date: Date(timeIntervalSince1970: messageID < 0 ? 1_000_000 - Double(messageID) : Double(messageID)),
      text: "Message \(messageID)", peerUserId: nil, peerThreadId: 1, chatId: 1, out: messageID < 0,
      status: messageID < 0 ? .sending : .sent
    )
    try message.saveMessage(db)
  }

  func save(messageID: Int64, randomID: Int64?) throws -> FullMessage {
    try queue.write { db in
      try Self.save(db, messageID: messageID, randomID: randomID)
      return try #require(try Self.query.filter(Column("messageId") == messageID).fetchOne(db))
    }
  }

  func rowID(_ messageID: Int64) throws -> Int64? {
    try queue.read { db in try Self.query.filter(Column("messageId") == messageID).fetchOne(db)?.id }
  }

  @discardableResult
  func editSilently(_ messageID: Int64, text: String, revision: Int64 = 1) throws -> FullMessage {
    try queue.write { db in
      try db.execute(
        sql: "UPDATE message SET text = ?, rev = ? WHERE chatId = 1 AND messageId = ?",
        arguments: [text, revision, messageID]
      )
      return try #require(try Self.query.filter(Column("messageId") == messageID).fetchOne(db))
    }
  }

  func editAtSameRevision(_ messageID: Int64, text: String) throws {
    try queue.write { db in
      try db.execute(
        sql: "UPDATE message SET text = ? WHERE chatId = 1 AND messageId = ?", arguments: [text, messageID]
      )
    }
  }

  func forgetCoverage() throws {
    try queue.write { db in try MessageHistoryCoverageStore.invalidateAll(db, chatId: 1) }
  }

  func deleteSilently(_ messageID: Int64) throws {
    _ = try queue.write { db in
      try Message.filter(Message.Columns.chatId == 1 && Message.Columns.messageId == messageID).deleteAll(db)
    }
  }

  func confirm(randomID: Int64, as messageID: Int64) throws -> FullMessage {
    try queue.write { db in
      try db.execute(
        sql: "UPDATE message SET messageId = ?, date = ?, status = ? WHERE chatId = 1 AND messageId = ?",
        arguments: [messageID, Date(timeIntervalSince1970: Double(messageID)), MessageSendingStatus.sent.rawValue, -randomID]
      )
      return try #require(try Self.query.filter(Column("messageId") == messageID).fetchOne(db))
    }
  }

  // MARK: Saved and published, as the app does

  func publish(_ update: MessagesPublisher.UpdateType) { publisher.publisher.send(update) }
  func reload() {
    // `waitForReads` waits for a read from here on, not one that was over already.
    transcriptReads.markSeen()
    publish(.reload(peer: Self.peer, animated: false))
  }

  func receive(_ messageID: Int64) throws {
    publish(.add(.init(messages: [try save(messageID: messageID, randomID: nil)], peer: Self.peer)))
  }

  func send(randomID: Int64) throws {
    publish(.add(.init(messages: [try save(messageID: -randomID, randomID: randomID)], peer: Self.peer)))
  }

  func edit(_ messageID: Int64, text: String, revision: Int64) throws {
    let row = try editSilently(messageID, text: text, revision: revision)
    publish(.update(.init(message: row, animated: false, peer: Self.peer)))
  }

  func delete(_ messageID: Int64) throws {
    try deleteSilently(messageID)
    publish(.delete(.init(messageIds: [messageID], peer: Self.peer)))
  }

  // MARK: Waiting

  /// Holds the main thread until a reload that is reading has its rows.
  func waitForReads() {
    guard model.hasPendingReload else { return }
    let before = transcriptReads.takeSeen()
    let deadline = ContinuousClock.now.advanced(by: .milliseconds(200))
    while transcriptReads.value == before, ContinuousClock.now < deadline { usleep(100) }
    // The rest of the read holds the queue; then its result travels to the main thread.
    try? queue.read { _ in }
    usleep(1_000)
    transcriptReads.markSeen()
  }

  func settle() async throws {
    let deadline = ContinuousClock.now.advanced(by: .seconds(10))
    while model.hasPendingReload {
      try #require(ContinuousClock.now < deadline, "a reload never finished")
      try await Task.sleep(for: .milliseconds(2))
    }
  }

  func expectMatchesDatabase() throws {
    let shown = reversed ? Array(model.messages.reversed()) : model.messages
    let oldest = try #require(shown.map(\.message.messageId).filter { $0 > 0 }.min())
    let (rows, metadata) = try queue.read { db in
      let rows = try Self.query.filter(Column("messageId") >= oldest || Column("messageId") <= 0).fetchAll(db)
      return try (rows, MessagesProgressiveViewModel.loadedWindowMetadata(db, peer: Self.peer, messages: model.messages))
    }
    let expected = MessagesProgressiveViewModel.stableSortedMessages(rows, reversed: false)
    #expect(shown.map(\.message.messageId) == expected.map(\.message.messageId))
    #expect(shown.map(\.message.text) == expected.map(\.message.text))
    #expect(model.windowMetadata == metadata)
    #expect(model.messagesByID.count == model.messages.count)
    #expect(model.messages.allSatisfy { model.messagesByID[$0.id] == $0 })
  }
}

/// Transcript reads that finished, counted on the database's thread.
private final class ReadCounter: Sendable {
  private let state = Mutex((total: 0, seen: 0))
  var value: Int { state.withLock { $0.total } }
  func count() { state.withLock { $0.total += 1 } }
  func takeSeen() -> Int { state.withLock { $0.seen } }
  func markSeen() { state.withLock { $0.seen = $0.total } }
}
