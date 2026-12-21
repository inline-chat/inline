import Foundation
import GRDB
import struct InlineProtocol.SearchMessagesGlobalInput
import Testing

@testable import InlineKit

@Suite("Local message search")
struct LocalMessageSearchTests {
  private let userId: Int64 = 1
  private let chatId: Int64 = 1001
  private let otherChatId: Int64 = 1002
  private let spaceId: Int64 = 77

  private func makeInMemoryDB() throws -> (DatabaseQueue, AppDatabase) {
    let queue = try DatabaseQueue(configuration: AppDatabase.makeConfiguration(passphrase: "123"))
    let appDatabase = try AppDatabase(queue)
    return (queue, appDatabase)
  }

  @Test("search finds cached messages with prefix matching")
  func searchFindsCachedMessages() async throws {
    let (queue, appDatabase) = try makeInMemoryDB()

    try await queue.write { db in
      try seedBase(db)
      try seedMessage(db, chatId: chatId, messageId: 1, text: "Deployment starts now")
      try seedMessage(db, chatId: chatId, messageId: 2, text: "Lunch starts later")
    }

    let results = try await LocalMessageSearch.search(
      db: appDatabase,
      query: "deploy",
      options: LocalMessageSearchOptions(peer: .thread(id: chatId), limit: 10)
    )

    #expect(results.map(\.messageId) == [1])
    #expect(results.first?.peer == .thread(id: chatId))
    #expect(results.first?.title == "Search Thread")
    #expect(results.first?.snippet.localizedCaseInsensitiveContains("Deployment") == true)
  }

  @Test("search can sort messages newest first")
  func searchCanSortNewestFirst() async throws {
    let (queue, appDatabase) = try makeInMemoryDB()

    try await queue.write { db in
      try seedBase(db)
      try seedMessage(db, chatId: chatId, messageId: 1, text: "shared ordering keyword")
      try seedMessage(db, chatId: chatId, messageId: 2, text: "shared ordering keyword")
    }

    let results = try await LocalMessageSearch.search(
      db: appDatabase,
      query: "keyword",
      options: LocalMessageSearchOptions(peer: .thread(id: chatId), limit: 10, sort: .newest)
    )

    #expect(results.map(\.messageId) == [2, 1])
  }

  @Test("search updates after message edit and delete")
  func searchTracksMessageChanges() async throws {
    let (queue, appDatabase) = try makeInMemoryDB()

    try await queue.write { db in
      try seedBase(db)
      try seedMessage(db, chatId: chatId, messageId: 1, text: "original text")
      try db.execute(
        sql: "UPDATE message SET text = ? WHERE chatId = ? AND messageId = ?",
        arguments: ["edited searchable text", chatId, 1]
      )
    }

    var results = try await LocalMessageSearch.search(
      db: appDatabase,
      query: "search",
      options: LocalMessageSearchOptions(peer: .thread(id: chatId), limit: 10)
    )
    #expect(results.map(\.messageId) == [1])

    try await queue.write { db in
      try Message.deleteMessages(db, messageIds: [1], chatId: chatId)
    }

    results = try await LocalMessageSearch.search(
      db: appDatabase,
      query: "search",
      options: LocalMessageSearchOptions(peer: .thread(id: chatId), limit: 10)
    )
    #expect(results.isEmpty)
  }

  @Test("search respects peer and space scope")
  func searchRespectsScope() async throws {
    let (queue, appDatabase) = try makeInMemoryDB()

    try await queue.write { db in
      try seedBase(db)
      try seedChat(db, id: otherChatId, title: "Other Thread", spaceId: nil)
      try seedDialog(db, chatId: otherChatId, spaceId: nil)
      try seedMessage(db, chatId: chatId, messageId: 1, text: "shared keyword")
      try seedMessage(db, chatId: otherChatId, messageId: 1, text: "shared keyword")
    }

    let peerResults = try await LocalMessageSearch.search(
      db: appDatabase,
      query: "shared",
      options: LocalMessageSearchOptions(peer: .thread(id: chatId), limit: 10)
    )
    #expect(peerResults.map(\.chatId) == [chatId])

    let spaceResults = try await LocalMessageSearch.search(
      db: appDatabase,
      query: "shared",
      options: LocalMessageSearchOptions(spaceId: spaceId, limit: 10)
    )
    #expect(spaceResults.map(\.chatId) == [chatId])
  }

  @Test("search applies sender, chat, type and date filters")
  func searchAppliesFilters() async throws {
    let (queue, appDatabase) = try makeInMemoryDB()
    let day = Date(timeIntervalSince1970: 1_780_000_000)

    try await queue.write { db in
      try seedBase(db)
      try User(id: 2, email: nil, firstName: "Sam").save(db)
      try seedChat(db, id: otherChatId, title: "Other Thread", spaceId: nil)
      for id in 1 ... 5 as ClosedRange<Int64> {
        try seedMessage(db, chatId: id == 5 ? otherChatId : chatId, messageId: id, text: "filtered keyword")
      }
      try db.execute(sql: "UPDATE message SET date = ?, fromId = 1", arguments: [day])
      try db.execute(sql: "UPDATE message SET fromId = 2 WHERE messageId = 2")
      try db.execute(sql: "UPDATE message SET hasLink = 1 WHERE messageId = 3")
      try db.execute(
        sql: "UPDATE message SET date = ? WHERE messageId = 4", arguments: [day.addingTimeInterval(86_400)]
      )
    }

    func found(_ filters: MessageSearchFilters) async throws -> Set<Int64> {
      let results = try await LocalMessageSearch.search(
        db: appDatabase, query: "keyword", options: LocalMessageSearchOptions(limit: 10, filters: filters)
      )
      return Set(results.map(\.messageId))
    }

    #expect(try await found(MessageSearchFilters()) == [1, 2, 3, 4, 5])
    #expect(try await found(MessageSearchFilters(fromUserId: 2)) == [2])
    #expect(try await found(MessageSearchFilters(peer: .thread(id: otherChatId))) == [5])
    #expect(try await found(MessageSearchFilters(kind: .links)) == [3])
    #expect(try await found(MessageSearchFilters(kind: .files)).isEmpty)
    #expect(try await found(MessageSearchFilters(since: day.addingTimeInterval(3_600))) == [4])
    #expect(try await found(MessageSearchFilters(before: day.addingTimeInterval(3_600))) == [1, 2, 3, 5])
    #expect(try await found(MessageSearchFilters(fromUserId: 1, before: day)).isEmpty)
  }

  @Test("the account-wide search is asked for the same filters")
  func requestCarriesFilters() {
    var input = SearchMessagesGlobalInput()
    MessageSearchFilters().apply(to: &input)
    #expect(input == SearchMessagesGlobalInput())

    let day = Date(timeIntervalSince1970: 1_780_000_000)
    MessageSearchFilters(
      peer: .thread(id: chatId), fromUserId: 2, kind: .files, since: day, before: day.addingTimeInterval(86_400)
    ).apply(to: &input)
    #expect(input.peerID == Peer.thread(id: chatId).toInputPeer())
    #expect(input.fromUserID == 2)
    #expect(input.filter == .filterDocuments)
    #expect(input.minDate == 1_780_000_000)
    #expect(input.maxDate == 1_780_086_399)
  }

  @Test("search excludes retained cache outside the active account catalog")
  func searchExcludesInactiveCatalogCache() async throws {
    let (queue, appDatabase) = try makeInMemoryDB()

    try await queue.write { db in
      try seedBase(db)
      try seedMessage(db, chatId: chatId, messageId: 1, text: "retained hidden keyword")
      try SpaceCatalogExclusion(spaceId: spaceId).save(db)
    }

    let results = try await LocalMessageSearch.search(
      db: appDatabase,
      query: "hidden",
      options: LocalMessageSearchOptions(limit: 10)
    )

    #expect(results.isEmpty)
    try await queue.read { (db: Database) throws -> Void in
      #expect(try Message.fetchCount(db) == 1)
      #expect(try Chat.fetchCount(db) == 1)
      #expect(try Space.fetchCount(db) == 1)
    }
  }

  @Test("search preserves ordinary cached history without a dialog")
  func searchPreservesOrdinaryHistoryWithoutDialog() async throws {
    let (queue, appDatabase) = try makeInMemoryDB()

    try await queue.write { db in
      try seedUser(db)
      try seedChat(db, id: otherChatId, title: "Cached Thread", spaceId: nil)
      try seedMessage(db, chatId: otherChatId, messageId: 1, text: "ordinary cached keyword")
    }

    let results = try await LocalMessageSearch.search(
      db: appDatabase,
      query: "cached",
      options: LocalMessageSearchOptions(limit: 10)
    )

    #expect(results.map(\.chatId) == [otherChatId])
  }

  @Test("search excludes only an exact omitted dialog while preserving its cache")
  func searchExcludesExactOmittedDialog() async throws {
    let (queue, appDatabase) = try makeInMemoryDB()

    try await queue.write { db in
      try seedUser(db)
      try seedChat(db, id: otherChatId, title: "Omitted Thread", spaceId: nil)
      try seedMessage(db, chatId: otherChatId, messageId: 1, text: "omitted cached keyword")
      try DialogCatalogStore.exclude(
        dialogID: Dialog.getDialogId(peerThreadId: otherChatId),
        in: db
      )
    }

    let results = try await LocalMessageSearch.search(
      db: appDatabase,
      query: "omitted",
      options: LocalMessageSearchOptions(limit: 10)
    )

    #expect(results.isEmpty)
    try await queue.read { (db: Database) throws -> Void in
      #expect(try Message.fetchCount(db) == 1)
      #expect(try Chat.fetchCount(db) == 1)
    }
  }

  @Test("clear tables leaves fts usable")
  func clearTablesLeavesFtsUsable() async throws {
    let (queue, appDatabase) = try makeInMemoryDB()

    try await queue.write { db in
      try seedBase(db)
      try seedMessage(db, chatId: chatId, messageId: 1, text: "clearable keyword")
      try AppDatabase.clearTables(db)

      for table in ["user", "space", "chat", "dialog", "message", "messageTextFts"] {
        let remaining = try Int.fetchOne(db, sql: "SELECT COUNT(*) FROM \"\(table)\"")
        #expect(remaining == 0)
      }
    }

    var results = try await LocalMessageSearch.search(
      db: appDatabase,
      query: "clearable",
      options: LocalMessageSearchOptions(limit: 10)
    )
    #expect(results.isEmpty)

    try await queue.write { db in
      try seedBase(db)
      try seedMessage(db, chatId: chatId, messageId: 2, text: "clearable keyword returns")
    }

    results = try await LocalMessageSearch.search(
      db: appDatabase,
      query: "clearable",
      options: LocalMessageSearchOptions(limit: 10)
    )
    #expect(results.map(\.messageId) == [2])
  }

  @Test("clear tables rolls back and identifies the failing phase")
  func clearTablesRollsBackOnFailure() async throws {
    let (queue, _) = try makeInMemoryDB()

    try await queue.write { db in
      try seedBase(db)
      try db.execute(
        sql: """
        CREATE TRIGGER prevent_logout_user_delete
        BEFORE DELETE ON user
        BEGIN
          SELECT RAISE(ABORT, 'simulated logout failure');
        END
        """
      )
    }

    do {
      try await queue.write { db in
        try AppDatabase.clearTables(db)
      }
      Issue.record("Expected logout cleanup to fail")
    } catch let error as AppDatabase.LogoutCleanupError {
      #expect(error.phase == .deleteRows)
      #expect(error.table == "user")
      #expect(error.localizedDescription.contains("simulated logout failure"))
    }

    try await queue.read { db in
      let userCount = try User.fetchCount(db)
      let spaceCount = try Space.fetchCount(db)
      let chatCount = try Chat.fetchCount(db)
      #expect(userCount == 1)
      #expect(spaceCount == 1)
      #expect(chatCount == 1)
    }
  }

  @Test("short and invalid queries do not search")
  func shortQueriesDoNotSearch() async throws {
    let (_, appDatabase) = try makeInMemoryDB()

    let empty = try await LocalMessageSearch.search(db: appDatabase, query: "a")
    let punctuation = try await LocalMessageSearch.search(db: appDatabase, query: "***")

    #expect(empty.isEmpty)
    #expect(punctuation.isEmpty)
  }

  private func seedBase(_ db: Database) throws {
    try seedUser(db)
    try seedSpace(db)
    try seedChat(db, id: chatId, title: "Search Thread", spaceId: spaceId)
    try seedDialog(db, chatId: chatId, spaceId: spaceId)
  }

  private func seedUser(_ db: Database) throws {
    try User(
      id: userId,
      email: "search@example.com",
      firstName: "Search",
      lastName: "User",
      username: "search"
    ).insert(db)
  }

  private func seedSpace(_ db: Database) throws {
    try Space(
      id: spaceId,
      name: "search-space",
      date: Date(timeIntervalSince1970: 1)
    ).insert(db)
  }

  private func seedChat(_ db: Database, id: Int64, title: String, spaceId: Int64?) throws {
    try Chat(
      id: id,
      date: Date(timeIntervalSince1970: 1),
      type: .thread,
      title: title,
      spaceId: spaceId
    ).insert(db)
  }

  private func seedDialog(_ db: Database, chatId: Int64, spaceId: Int64?) throws {
    var dialog = Dialog(optimisticForChat: Chat(
      id: chatId,
      date: Date(timeIntervalSince1970: 1),
      type: .thread,
      title: nil,
      spaceId: spaceId
    ))
    dialog.spaceId = spaceId
    dialog.chatId = chatId
    try dialog.insert(db)
  }

  private func seedMessage(_ db: Database, chatId: Int64, messageId: Int64, text: String) throws {
    var message = Message(
      messageId: messageId,
      fromId: userId,
      date: Date(timeIntervalSince1970: TimeInterval(messageId)),
      text: text,
      peerUserId: nil,
      peerThreadId: chatId,
      chatId: chatId
    )
    try message.saveMessage(db)
  }
}
